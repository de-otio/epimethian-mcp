import { z } from "zod";
import TurndownService from "turndown";
import { readFromKeychain, saveToKeychain, PROFILE_NAME_RE } from "../shared/keychain.js";
import { getProfileSettings, profileSettingsOf, type RegistryRead } from "../shared/profiles.js";
import {
  testConnection,
  verifyTenantIdentity,
  fetchTenantInfo,
} from "../shared/test-connection.js";
import { escapeXmlText } from "./converter/escape.js";
import {
  escapeFenceContent,
  fenceUntrusted,
  sanitiseTenantText,
} from "./converter/untrusted-fence.js";

declare const __PKG_VERSION__: string;
import { pageCache } from "./page-cache.js";
import { writeBudget } from "./write-budget.js";
import { invalidateForPage } from "./confirmation-tokens.js";
import {
  Semaphore,
  decideRetry,
  httpTimeoutMs,
  DEFAULT_MAX_CONCURRENCY,
  DEFAULT_ACQUIRE_TIMEOUT_MS,
  type HttpKind,
} from "./request-policy.js";
import {
  resolvePosture,
  resolveEffectivePosture,
  resolveUnverifiedStatusFlag,
  resolveUnverifiedStatusLocale,
} from "./config.js";
import { resolveV2NextLink } from "./pagination-cursor.js";
import type { HistoricalSource } from "./historical-source.js";
import {
  buildApiBases,
  requestBaseFor,
  requireV1,
  isCredentialedUrl,
  assertCredentialedUrl,
  resolveNextLink,
  type ApiMode,
} from "./api-base.js";
import { capabilitiesFor } from "./api-capabilities.js";
import { tokenExpiryState, todayUtc } from "../shared/token-expiry.js";
import { bodySaysScopeMismatch } from "../shared/gateway-scopes.js";

// --- Client label (set once from index.ts after MCP initialize handshake) ---

// Character class for safe client-label output. Intentionally narrow: ANSI
// escape sequences, newlines, and other control chars are stripped so a
// malicious MCP client cannot inject log-line breaks or terminal escapes
// via its declared name. The set covers real-world labels like
// "Claude Code", "Cursor (1.2.3)", and "VS Code / Continue".
const CLIENT_LABEL_DISALLOWED_RE = /[^A-Za-z0-9 _./()\-]/g;

let _clientLabel: string | undefined;
export function setClientLabel(label: string | undefined): void {
  if (!label) {
    _clientLabel = undefined;
    return;
  }
  const sanitized = label.replace(CLIENT_LABEL_DISALLOWED_RE, "").slice(0, 80);
  _clientLabel = sanitized || undefined;
}

// --- Configuration ---

export interface Config {
  url: string;
  email: string;
  profile: string | null;
  /**
   * Legacy boolean read-only flag derived from `posture`. `true` iff
   * `posture === "read-only"`. Kept populated so existing `writeGuard`
   * call sites continue to work; prefer `posture` for new code.
   */
  readOnly: boolean;
  /**
   * Configured MCP access posture from design doc #14 (tri-state).
   * "detect" is resolved to a concrete "read-only" | "read-write" by the
   * startup probe in Track O1; until that ships, callers should treat
   * "detect" as "read-write" to preserve current behavior.
   *
   * Optional on the type so that pre-existing test fixtures that construct
   * Config literals continue to compile; the runtime value is always
   * populated by `getConfig()`.
   */
  posture?: "read-only" | "read-write" | "detect";
  attribution: boolean;
  /** Design doc #13 — default "AI-edited" status badge toggle. Optional for the same reason as posture. */
  unverifiedStatus?: boolean;
  /** Optional locale override for the badge label. */
  unverifiedStatusLocale?: string;
  /** Optional full-label override (bypasses locale table). */
  unverifiedStatusName?: string;
  /** Optional color override. */
  unverifiedStatusColor?: "#FFC400" | "#2684FF" | "#57D9A3" | "#FF7452" | "#8777D9";
  /**
   * Contract C1. "site": requests go to the site URL (Basic auth, v1 + v2).
   * "gateway": requests go to api.atlassian.com/ex/confluence/{sealedCloudId}
   * (scoped tokens; v2 only). Set from the keychain record's `apiMode`; env-var
   * mode is always "site". Built by `buildApiBases` (api-base.ts) only.
   */
  apiMode: ApiMode;
  /** v2 REST base. Every v2 URL is built from this. */
  apiV2: string;
  /** v1 REST base; `null` in gateway mode. Read it only through `requireV1`. */
  apiV1: string | null;
  authHeader: string;
  jsonHeaders: Record<string, string>;
  /** Tenant seal: cloudId stored in the keychain entry for this profile (undefined for env-var mode or pre-seal profiles). */
  sealedCloudId?: string;
  /** Tenant seal: display name stored alongside the cloudId, used for human-readable error messages. */
  sealedDisplayName?: string;
  /** Scoped token expiry (`YYYY-MM-DD`) from the keychain record. Gateway mode only; read by validateStartup. */
  tokenExpiry?: string;
  /**
   * Effective posture after resolving configured tri-state + probe result.
   * Populated by validateStartup() — always set at runtime after startup.
   * Optional on the type so pre-existing test fixtures that construct Config
   * literals continue to compile (same pattern as `posture?`).
   */
  effectivePosture?: "read-only" | "read-write";
  /**
   * Raw result from the write-capability probe. null when posture is not "detect"
   * (probe is skipped). Populated by validateStartup().
   * Optional for the same reason as effectivePosture.
   */
  probedCapability?: "write" | "read-only" | "inconclusive" | null;
  /**
   * How effectivePosture was determined: user config, probe result, or default.
   * Populated by validateStartup().
   * Optional for the same reason as effectivePosture.
   */
  postureSource?: "profile" | "probe" | "default";
}

let _config: Config | null = null;

/**
 * Thrown when CONFLUENCE_PROFILE names a profile that has no keychain entry.
 * Recoverable — the server starts in setup-needed mode rather than exiting.
 */
export class ProfileNotConfiguredError extends Error {
  readonly profile: string;
  constructor(profile: string) {
    super(`No credentials found for profile "${profile}"`);
    this.name = "ProfileNotConfiguredError";
    this.profile = profile;
  }
}

/**
 * Resolve credentials from environment / keychain without caching.
 * Exported for testability — callers should use getConfig() instead.
 *
 * Resolution order (no merging across sources):
 *   1. CONFLUENCE_PROFILE env var → read all fields from named keychain entry
 *   2. All 3 env vars set → use directly (CI/CD mode)
 *   3. Anything else (partial env vars, or none) → hard error
 *
 * Throws ProfileNotConfiguredError if a valid profile is named but has no
 * keychain entry — the server can recover by entering setup-needed mode.
 * All other credential errors still call process.exit(1).
 */
export async function resolveCredentials(): Promise<{
  url: string;
  email: string;
  apiToken: string;
  profile: string | null;
  sealedCloudId?: string;
  sealedDisplayName?: string;
  apiMode?: "gateway";
  tokenExpiry?: string;
}> {
  const profileEnv = process.env.CONFLUENCE_PROFILE || "";
  const urlEnv = process.env.CONFLUENCE_URL?.replace(/\/$/, "") || "";
  const emailEnv = process.env.CONFLUENCE_EMAIL || "";
  const tokenEnv = process.env.CONFLUENCE_API_TOKEN || "";

  // Step 1: Named profile
  if (profileEnv) {
    if (!PROFILE_NAME_RE.test(profileEnv)) {
      console.error(
        `Invalid CONFLUENCE_PROFILE: "${profileEnv}". Use lowercase alphanumeric and hyphens only (1-63 chars).`
      );
      process.exit(1);
    }
    const creds = await readFromKeychain(profileEnv);
    if (!creds) {
      throw new ProfileNotConfiguredError(profileEnv);
    }
    return {
      url: creds.url.replace(/\/$/, ""),
      email: creds.email,
      apiToken: creds.apiToken,
      profile: profileEnv,
      sealedCloudId: creds.cloudId,
      sealedDisplayName: creds.tenantDisplayName,
      ...(creds.apiMode === "gateway" ? { apiMode: "gateway" as const } : {}),
      ...(creds.tokenExpiry !== undefined ? { tokenExpiry: creds.tokenExpiry } : {}),
    };
  }

  // Step 2: All three env vars set (CI/CD mode)
  if (urlEnv && emailEnv && tokenEnv) {
    // Clear token from process env to reduce exposure window
    delete process.env.CONFLUENCE_API_TOKEN;
    return { url: urlEnv, email: emailEnv, apiToken: tokenEnv, profile: null };
  }

  // Step 3: Anything else — hard error
  // No partial env vars, no legacy keychain fallback.
  const setVars = [
    urlEnv && "CONFLUENCE_URL",
    emailEnv && "CONFLUENCE_EMAIL",
    tokenEnv && "CONFLUENCE_API_TOKEN",
  ].filter(Boolean);

  if (setVars.length > 0) {
    console.error(
      `Error: Partial credentials detected (${setVars.join(", ")} set, but not all three).\n` +
        "Either set CONFLUENCE_PROFILE or provide all three environment variables " +
        "(CONFLUENCE_URL, CONFLUENCE_EMAIL, CONFLUENCE_API_TOKEN).\n" +
        "Run `epimethian-mcp setup --profile <name>` for guided setup."
    );
    process.exit(1);
  }

  console.error(
    "Missing Confluence credentials. Set CONFLUENCE_PROFILE environment variable, " +
      "or run `epimethian-mcp setup --profile <name>` to configure."
  );
  process.exit(1);
}

/**
 * The resolved, frozen configuration (cached for the process).
 *
 * `opts.registry` is the one registry read `main()` made at startup (D13); it
 * is used instead of reading the file again. Without it, the registry is read
 * here. Either way an unreadable registry throws `RegistryUnreadableError`:
 * there is no fallback to default settings or posture "detect".
 */
export async function getConfig(opts: { readonly registry?: RegistryRead } = {}): Promise<Config> {
  if (_config) return _config;

  const { url, email, apiToken, profile, sealedCloudId, sealedDisplayName, apiMode, tokenExpiry } =
    await resolveCredentials();

  // Gateway mode derives its base from the sealed cloudId only. A record that
  // claims gateway mode without one (hand-edited keychain) must stop here, with
  // a message, rather than fall back to the site URL: a scoped token is not
  // valid there and the fallback would hide the broken seal.
  if (apiMode === "gateway" && !sealedCloudId) {
    console.error(
      `Error: Profile "${profile}" is in gateway mode (scoped API token) but has no tenant seal (cloudId).\n` +
        `Run \`epimethian-mcp setup --profile ${profile}\` to configure it again.`
    );
    process.exit(1);
  }

  // Resolve configuration from profile registry and environment.
  // Throws RegistryUnreadableError on an unreadable file (fail closed).
  const registrySettings = !profile
    ? undefined
    : opts.registry !== undefined
      ? profileSettingsOf(opts.registry, profile)
      : await getProfileSettings(profile);

  // Posture (design doc #14): tri-state with legacy readOnly alias.
  // Until Track O1's startup probe ships, "detect" is treated as "read-write"
  // to preserve existing behavior. The legacy readOnly boolean is derived.
  const posture = resolvePosture(registrySettings);
  const readOnly = posture === "read-only";

  // Attribution flag: disabled if registry or env var says so.
  const attribution =
    (registrySettings?.attribution !== false) &&
    (process.env.CONFLUENCE_ATTRIBUTION !== "false");

  // Unverified-status badge (design doc #13).
  const unverifiedStatus = resolveUnverifiedStatusFlag(registrySettings);
  const unverifiedStatusLocale = resolveUnverifiedStatusLocale(registrySettings);
  const unverifiedStatusName = registrySettings?.unverifiedStatusName;
  const unverifiedStatusColor = registrySettings?.unverifiedStatusColor;

  // Confluence exposes two API generations:
  //   - v2 (REST): /wiki/api/v2  — used for page CRUD, spaces, children
  //   - v1 (REST): /wiki/rest/api — used for CQL search and for listing/uploading
  //     attachments by page. (v2 has since grown /attachments/{id}, which is what
  //     downloadAttachment uses; there is still no v2 upload or by-page listing.)
  const authHeader =
    "Basic " + Buffer.from(`${email}:${apiToken}`).toString("base64");

  // Deep-freeze: jsonHeaders must be frozen separately because Object.freeze
  // is shallow. Without this, callers could mutate config.jsonHeaders.Authorization
  // at runtime, breaking the immutability contract getConfig advertises.
  const jsonHeaders = Object.freeze({
    Authorization: authHeader,
    "Content-Type": "application/json",
  });

  let bases: ReturnType<typeof buildApiBases>;
  try {
    bases = buildApiBases({ url, apiMode: apiMode ?? "site", sealedCloudId });
  } catch (err) {
    // Only gateway mode can throw (a malformed seal). Say why and stop.
    console.error(`Error: ${err instanceof Error ? err.message : String(err)}`);
    process.exit(1);
  }

  _config = Object.freeze({
    url,
    email,
    profile,
    readOnly,
    posture,
    attribution,
    unverifiedStatus,
    unverifiedStatusLocale,
    unverifiedStatusName,
    unverifiedStatusColor,
    // C1: the only derivation of API bases. Gateway mode is built from the
    // sealed cloudId alone, never from the site URL or any user input.
    ...bases,
    authHeader,
    jsonHeaders,
    sealedCloudId,
    sealedDisplayName,
    ...(tokenExpiry !== undefined ? { tokenExpiry } : {}),
    // Placeholders — overwritten by validateStartup() once the probe runs.
    // Until then, treat as read-write to preserve existing behavior.
    effectivePosture: (posture === "read-only" ? "read-only" : "read-write") as "read-only" | "read-write",
    probedCapability: null as "write" | "read-only" | "inconclusive" | null,
    postureSource: "default" as "profile" | "probe" | "default",
  });
  return _config;
}

/**
 * Probe whether the current credentials have write capability.
 *
 * Strategy:
 *  1. Primary: GET /wiki/rest/api/user/current/permission/space/{spaceKey}
 *     against the first accessible space. A `create` operation on `page`
 *     content type in the response indicates write capability.
 *  2. Fallback (when primary returns 404 or no spaces are available):
 *     PUT /wiki/api/v2/pages/999999999999 with a trivially bad body.
 *     - 403 → "read-only" (permission denied)
 *     - 404 / 400 / 409 → "write" (token can write; hit a non-existent page, bad body or conflict)
 *     - 401 → rethrown (auth failure, not a capability question), except in
 *       gateway mode when the body says "scope does not match" → "read-only"
 * 3. Any other answer or error (410, 429, other 4xx, 5xx, transport) →
 *    "inconclusive" (logs a warning); posture "detect" then resolves to read-only.
 *
 * Returns one of: "write" | "read-only" | "inconclusive"
 */
/** Dry-run `PUT /pages/999999999999` answers that prove the token may write (see probeWriteCapability). */
const DRY_RUN_WRITE_CAPABLE_STATUSES: ReadonlySet<number> = new Set([400, 404, 409]);

export async function probeWriteCapability(): Promise<"write" | "read-only" | "inconclusive"> {
  const cfg = await getConfig();

  // --- Primary strategy: permission endpoint against first accessible space ---
  try {
    const spaces = await getSpaces(1);
    if (spaces.length > 0) {
      const spaceKey = spaces[0].key;
      const permUrl = new URL(
        `${requireV1(cfg, "writeProbe.spacePermissions")}/user/current/permission/space/${encodeURIComponent(spaceKey)}`
      );
      permUrl.searchParams.set("operationKey", "create");
      permUrl.searchParams.set("targetType", "page");

      try {
        const raw = (await confluenceJson(permUrl.toString())) as unknown;
        // The response is typically { operation: { operation: "create", targetType: "page" }, havePermission: boolean }
        // When operationKey+targetType are specified, Confluence returns a single permission object.
        if (raw && typeof raw === "object") {
          const obj = raw as Record<string, unknown>;
          if (obj.havePermission === true) return "write";
          if (obj.havePermission === false) return "read-only";
          // Older Cloud returns an array of permitted operations — look for "create" on "page"
          if (Array.isArray(obj.permissions)) {
            const perms = obj.permissions as Array<Record<string, unknown>>;
            const hasCreate = perms.some((p) => {
              const op = p.operation as Record<string, unknown> | undefined;
              return op?.operation === "create" && op?.targetType === "page";
            });
            return hasCreate ? "write" : "read-only";
          }
        }
        // Unexpected shape — fall through to dry-run
      } catch (permErr) {
        if (permErr instanceof ConfluenceAuthError) throw permErr;
        if (permErr instanceof ConfluenceNotFoundError) {
          // Endpoint not available — fall through to dry-run
        } else if (permErr instanceof ConfluencePermissionError) {
          return "read-only";
        }
        // Any other error from permission endpoint — try dry-run
      }
    }
  } catch (spacesErr) {
    if (spacesErr instanceof ConfluenceAuthError) throw spacesErr;
    // Cannot list spaces — fall through to dry-run
  }

  // --- Fallback strategy: dry-run PUT against a non-existent page ---
  try {
    await confluenceSend(`${cfg.apiV2}/pages/999999999999`, {
      method: "PUT",
      body: JSON.stringify({}),
    });
    // 2xx would be very surprising, but if it happens the token can write
    return "write";
  } catch (err) {
    if (err instanceof ConfluenceAuthError) {
      // Gateway mode: a scoped token without the page-write scope answers
      // 401 "Unauthorized; scope does not match" (live, 2026-11-22), not 403.
      // The token authenticated (the spaces read before this passed); it just
      // cannot update pages. Any other 401 is still an auth failure.
      if (cfg.apiMode === "gateway" && bodySaysScopeMismatch(err.rawBody)) return "read-only";
      throw err;
    }
    if (err instanceof ConfluencePermissionError) return "read-only";
    // Only the answers that show the write got past the scope check and failed on
    // the (missing) page or the empty body prove write capability:
    //   404 page not found, 400 body rejected, 409 version conflict.
    // Anything else (410 gone, 429 throttled, 422, 5xx, a refused redirect,
    // a transport error) proves nothing: inconclusive, which "detect" resolves
    // to read-only (resolveEffectivePosture).
    if (err instanceof ConfluenceApiError && DRY_RUN_WRITE_CAPABLE_STATUSES.has(err.status)) {
      return "write";
    }
    console.error(
      `epimethian-mcp: warning — write-capability probe was inconclusive: ${
        err instanceof Error ? sanitizeError(err.message) : String(err)
      }`
    );
    return "inconclusive";
  }
}

/**
 * Validate credentials against the Confluence instance before accepting tool calls.
 * Site mode:
 * 1. Test authentication (GET spaces)
 * 2. Verify tenant identity (email matches)
 * 3. Tenant seal: verify cloudId matches the one sealed at setup time.
 *    Opportunistically seal pre-5.5 profiles on first startup after upgrade.
 * Gateway mode (scoped token; doc/design/gateway-mode.md §4), in this order:
 * 1. Token expiry: an expired date is a startup error, before any request.
 * 2. Tenant seal: tenant_info on the site URL (unauthenticated) must return the
 *    sealed cloudId. This is the tenant guard: the v1 email identity check
 *    cannot run on the gateway.
 * 3. GET spaces?limit=1 through the pinned gateway base.
 * Both modes then:
 * 4. Capability probe (when posture === "detect") + effective-posture resolution
 * 5. Log connection info to stderr
 */
export async function validateStartup(config: Config): Promise<void> {
  const { url, email, profile } = config;
  // Extract apiToken from authHeader (it's baked into the Basic auth)
  // We need raw credentials for testConnection/verifyTenantIdentity
  const decoded = Buffer.from(
    config.authHeader.replace("Basic ", ""),
    "base64"
  ).toString();
  const colonIndex = decoded.indexOf(":");
  const apiToken = decoded.slice(colonIndex + 1);

  const gateway = config.apiMode === "gateway";
  let expiryWarning: string | undefined;

  if (gateway) {
    // Gateway mode needs a profile (and with it a seal): env-var mode is site-only.
    if (!profile) {
      console.error("Error: gateway mode needs a profile with a tenant seal.");
      process.exit(1);
    }
    const setupHint = `Run \`epimethian-mcp setup --profile ${profile}\` to configure a new token.`;

    // G1: token expiry, before any request leaves the machine.
    const expiry = tokenExpiryState(config.tokenExpiry, todayUtc());
    if (expiry.kind === "expired") {
      console.error(
        `Error: the scoped API token for profile "${profile}" expired on ${config.tokenExpiry}.\n` +
          `Create a new token at https://id.atlassian.com/manage-profile/security/api-tokens. ${setupHint}`
      );
      process.exit(1);
    }
    if (expiry.kind === "soon") {
      const when =
        expiry.daysLeft === 0
          ? "today"
          : `in ${expiry.daysLeft} day${expiry.daysLeft === 1 ? "" : "s"}`;
      expiryWarning =
        `warning — the scoped API token for profile "${profile}" expires ${when} ` +
        `(${config.tokenExpiry}). ${setupHint}`;
    }

    // G2: the site must still be the sealed tenant. Unauthenticated, so the
    // scoped token never reaches the site origin.
    await verifyOrSealTenant(config, apiToken);

    // G3: the token must work through the pinned gateway base.
    const connResult = await testConnection(requestBaseFor(config), email, apiToken, { gateway: true });
    if (!connResult.ok) {
      console.error(
        `Error: Atlassian API gateway rejected the credentials for profile "${profile}"\n${connResult.message}\n${setupHint}`
      );
      process.exit(1);
    }
    // G4: verifyTenantIdentity is skipped on purpose: it calls v1 /user/current, which
    // the gateway does not serve. The tenant guard in this mode has two legs, both
    // ours: (1) the sealed cloudId, checked against the site's tenant_info (G2) at
    // every start; (2) the gateway-prefix pin on every credentialed request
    // (sendGuarded: isCredentialedUrl, no redirects). The token is NOT assumed to be
    // bound to one site: Atlassian most likely picks the site from the cloudId in
    // the path, so the pin is what keeps requests on the sealed tenant.
  } else {
    // Step 1: Authentication check
    const connResult = await testConnection(url, email, apiToken);
    if (!connResult.ok) {
      const profileHint = profile
        ? `Run \`epimethian-mcp setup --profile ${profile}\` to update credentials.`
        : "Check your CONFLUENCE_URL, CONFLUENCE_EMAIL, and CONFLUENCE_API_TOKEN.";
      console.error(
        `Error: Confluence credentials rejected by ${url}\n${connResult.message}\n${profileHint}`
      );
      process.exit(1);
    }

    // Step 2: Tenant identity verification
    const identityResult = await verifyTenantIdentity(url, email, apiToken);
    if (!identityResult.ok) {
      const profileHint = profile
        ? `Run \`epimethian-mcp setup --profile ${profile}\` to reconfigure.`
        : "Check your credential configuration.";
      console.error(
        `Error: Tenant identity mismatch for ${profile ? `profile "${profile}"` : "configured credentials"}.\n` +
          `Expected user: ${email}\n` +
          (identityResult.authenticatedEmail
            ? `Authenticated as: ${identityResult.authenticatedEmail}\n`
            : "") +
          `This may indicate a DNS or configuration issue. ${profileHint}`
      );
      process.exit(1);
    }

    // Step 3: Tenant seal verification (skipped for env-var mode — no keychain entry to seal).
    if (profile) {
      await verifyOrSealTenant(config, apiToken);
    }
  }

  // Step 4: Capability probe + effective-posture resolution
  const configuredPosture = config.posture ?? "detect";
  let probedCapability: "write" | "read-only" | "inconclusive" | null = null;

  if (configuredPosture === "detect") {
    try {
      probedCapability = await probeWriteCapability();
    } catch (err) {
      // ConfluenceAuthError from the probe means auth already failed in step 1;
      // shouldn't normally reach here, but treat as inconclusive to avoid masking the auth error.
      console.error(
        `epimethian-mcp: warning — write-capability probe threw unexpectedly: ${
          err instanceof Error ? err.message : String(err)
        }`
      );
      probedCapability = "inconclusive";
    }
  }

  const resolved = resolveEffectivePosture(configuredPosture, probedCapability);

  // Replace the frozen _config with a new frozen object that includes the resolved fields.
  // This is safe because validateStartup() runs once during startup, before tools are registered.
  _config = Object.freeze({
    ..._config!,
    effectivePosture: resolved.effective,
    probedCapability,
    postureSource: resolved.source,
  });

  // Step 5: Log connection info + posture banner
  const profileLabel = profile ? `profile: ${profile}` : "env-var mode";
  const readOnlyLabel = config.readOnly ? ", READ-ONLY" : "";
  const attributionLabel = config.attribution ? "" : ", NO-ATTRIBUTION";
  if (gateway) {
    console.error(
      `epimethian-mcp: connected to ${url} as ${email} via the Atlassian API gateway ` +
        `(scoped token, tenant sealed; ${profileLabel}${readOnlyLabel})`
    );
    console.error(
      `[epimethian-mcp] Gateway mode: the email identity check is skipped; the sealed tenant ` +
        `(cloudId ${config.sealedCloudId}) and the pinned gateway path are the tenant guard. ` +
        `Tools that need the v1 API are not registered.`
    );
    if (expiryWarning) console.error(`epimethian-mcp: ${expiryWarning}`);
  } else {
    console.error(
      `epimethian-mcp: connected to ${url} as ${email} (${profileLabel}${readOnlyLabel}${attributionLabel})`
    );
  }

  const modeLabel = resolved.effective === "read-only" ? "read-only" : "read-write";
  console.error(
    `[epimethian-mcp] Profile "${profile ?? "env-var"}" — mode: ${modeLabel} (source: ${resolved.source}).`
  );
  if (resolved.warning) {
    console.error(`[epimethian-mcp] Warning: ${resolved.warning}`);
  }
}

/**
 * Verify the live tenant's cloudId against the one sealed at setup time.
 *
 * Failure modes:
 *   - Seal mismatch (stored cloudId ≠ live cloudId): hard-exit. Core guard.
 *   - Sealed profile + tenant_info endpoint unreachable: hard-exit. A
 *     selective block on the endpoint would otherwise let an attacker with
 *     a mis-pointed URL bypass the seal.
 *   - Pre-5.5 profile (no stored cloudId) + tenant_info unreachable:
 *     graceful degrade — log a warning and continue; seal will be
 *     attempted again on next startup.
 *   - Pre-5.5 profile + tenant_info reachable: opportunistic seal.
 *     Fetch the cloudId and write it back to the keychain entry.
 *
 * Callers must ensure `config.profile` is non-null.
 */
async function verifyOrSealTenant(config: Config, apiToken: string): Promise<void> {
  const { url, email, profile, sealedCloudId, sealedDisplayName } = config;
  if (!profile) return;

  // Gateway mode: no credential may reach the site origin, so ask unauthenticated.
  const live =
    config.apiMode === "gateway"
      ? await fetchTenantInfo(url, email, apiToken, { authenticated: false })
      : await fetchTenantInfo(url, email, apiToken);
  if (!live.ok) {
    if (sealedCloudId) {
      // Sealed profile: we cannot verify the live tenant, so we must refuse.
      // Distinct from a mismatch — an attacker who can selectively block
      // `/_edge/tenant_info` (network MITM, DNS, egress filter) would
      // otherwise bypass the seal entirely. Fail closed.
      console.error(
        `Error: Tenant seal cannot be verified for profile "${profile}".\n` +
          `  Expected tenant : ${sealedDisplayName ?? "(unknown)"} (cloudId ${sealedCloudId})\n` +
          `  URL             : ${url}\n` +
          `  Reason          : tenant_info endpoint unreachable (${live.message})\n` +
          `\n` +
          `This is distinct from a tenant mismatch — the seal check did not run because ` +
          `the verification endpoint was unavailable. Refusing to connect to prevent ` +
          `cross-tenant writes in the face of a selective network block. Check network ` +
          `connectivity to ${url}, or run \`epimethian-mcp setup --profile ${profile}\` ` +
          `if the tenant has legitimately moved.`
      );
      process.exit(1);
    }

    // Pre-5.5 profile with no stored seal — graceful degrade. Nothing to
    // verify against, and blocking here would break upgrade paths for users
    // whose tenants legitimately lack this endpoint.
    console.error(
      `epimethian-mcp: warning — tenant_info unavailable for profile "${profile}" (${live.message}). ` +
        `Skipping tenant seal check (will retry on next startup).`
    );
    return;
  }

  const liveCloudId = live.info.cloudId;
  const liveDisplayName = live.info.displayName;

  if (sealedCloudId) {
    if (sealedCloudId !== liveCloudId) {
      console.error(
        `Error: Tenant seal mismatch for profile "${profile}".\n` +
          `  Expected tenant : ${sealedDisplayName ?? "(unknown)"} (cloudId ${sealedCloudId})\n` +
          `  Live tenant     : ${liveDisplayName} (cloudId ${liveCloudId})\n` +
          `  URL             : ${url}\n` +
          `\n` +
          `This indicates the profile's stored URL/credentials now point at a different ` +
          `Atlassian tenant than when the profile was created. Refusing to connect to ` +
          `prevent cross-tenant writes. Run \`epimethian-mcp setup --profile ${profile}\` ` +
          `to reconfigure if this change was intentional.`
      );
      process.exit(1);
    }
    return;
  }

  // Opportunistic seal: profile has no cloudId yet (pre-5.5 setup). Write it
  // back to the keychain so future startups are protected. Read the current
  // entry first so we preserve url/email/apiToken exactly as stored.
  const stored = await readFromKeychain(profile);
  if (!stored) {
    // Shouldn't happen — we just resolved from this profile. Skip silently.
    return;
  }
  try {
    await saveToKeychain(
      {
        ...stored,
        cloudId: liveCloudId,
        tenantDisplayName: liveDisplayName,
      },
      profile
    );
    console.error(
      `epimethian-mcp: sealed profile "${profile}" to tenant "${liveDisplayName}" ` +
        `(cloudId ${liveCloudId}). Future startups will verify this seal.`
    );
  } catch (err) {
    const message = err instanceof Error ? err.message : String(err);
    console.error(
      `epimethian-mcp: warning — could not write tenant seal for profile "${profile}" (${message}). ` +
        `Continuing without seal; will retry on next startup.`
    );
  }
}

// --- Zod response schemas (runtime validation) ---

export const PageSchema = z.object({
  id: z.string(),
  title: z.string(),
  spaceId: z.string().optional(),
  space: z.object({ key: z.string() }).optional(),
  version: z.object({ number: z.number() }).optional(),
  excerpt: z.string().optional(),
  body: z
    .object({
      storage: z.object({ value: z.string() }).optional(),
      value: z.string().optional(),
    })
    .optional(),
  _links: z
    .object({
      base: z.string().optional(),
      webui: z.string().optional(),
    })
    .optional(),
});

/** The two v2 content kinds the read tools understand. */
export type ContentType = "page" | "blogpost";

/**
 * `contentType` is set by `getContent` only; it is never read from the API
 * response (it is not part of PageSchema), so a tenant cannot spoof it.
 */
export type PageData = z.infer<typeof PageSchema> & { contentType?: ContentType };

const PagesResultSchema = z.object({
  results: z.array(PageSchema).default([]),
});

const SpaceSchema = z.object({
  id: z.string(),
  key: z.string(),
  name: z.string(),
  type: z.string(),
});

const SpacesResultSchema = z.object({
  results: z.array(SpaceSchema).default([]),
});

export type SpaceData = z.infer<typeof SpaceSchema>;

const AttachmentSchema = z.object({
  id: z.string(),
  title: z.string(),
  // Present when the request asks for `expand=version`.
  version: z.object({ number: z.number().int().positive() }).optional(),
  extensions: z
    .object({
      fileSize: z.number().optional(),
      mediaType: z.string().optional(),
    })
    .optional(),
  _links: z.object({ download: z.string().optional() }).optional(),
});

const AttachmentsResultSchema = z.object({
  results: z.array(AttachmentSchema).default([]),
});

export type AttachmentData = z.infer<typeof AttachmentSchema>;

export const LabelSchema = z.object({
  id: z.string(),
  prefix: z.enum(["global", "my", "team", "system"]),
  name: z.string(),
});

export type LabelData = z.infer<typeof LabelSchema>;

const LabelsResultSchema = z.object({
  results: z.array(LabelSchema).default([]),
});

// Content state (page status badge) — v1 only
export const ContentStateSchema = z.object({
  name: z.string(),
  color: z.string(),
}).strict();

export type ContentStateData = z.infer<typeof ContentStateSchema>;

export const CommentSchema = z.object({
  id: z.string().regex(/^\d+$/),
  status: z.string().optional(),
  pageId: z.string().optional(),
  blogPostId: z.string().optional(),
  parentCommentId: z.string().nullable().optional(),
  version: z.object({
    number: z.number(),
    createdAt: z.string().optional(),
    authorId: z.string().optional(),
  }).optional(),
  body: z.object({
    storage: z.object({ value: z.string() }).optional(),
  }).optional(),
  resolutionStatus: z.string().optional(),
  // Inline comments: which marker in the body they hang on, and the text
  // that was highlighted. Both spellings are accepted (kebab-case is what v2
  // documents; camelCase is tolerated). Read by archive_and_delete only.
  properties: z
    .object({
      "inline-marker-ref": z.string().optional(),
      "inline-original-selection": z.string().optional(),
      inlineMarkerRef: z.string().optional(),
      inlineOriginalSelection: z.string().optional(),
    })
    .optional(),
  _links: z.object({ webui: z.string().optional() }).optional(),
});

export type CommentData = z.infer<typeof CommentSchema>;

const CommentsResultSchema = z.object({
  results: z.array(CommentSchema).default([]),
});

const UploadResultSchema = z.object({
  results: z
    .array(
      z.object({
        title: z.string(),
        id: z.string(),
        version: z.object({ number: z.number().int().positive() }).optional(),
        extensions: z.object({ fileSize: z.number().optional() }).optional(),
      })
    )
    .default([]),
});

// --- Version history schemas ---

const VersionMetadataSchema = z.object({
  number: z.number(),
  // Anonymous or deleted users may lack either field; one such version must
  // not make the whole history unreadable.
  by: z.object({
    displayName: z.string().default("unknown user"),
    accountId: z.string().default(""),
    // v2 only: false when the account id stands in for a name the author lookup could not give.
    nameResolved: z.boolean().optional(),
  }).prefault({}),
  when: z.string(),
  message: z.string().default(""),
  minorEdit: z.boolean(),
});

export type VersionMetadata = z.infer<typeof VersionMetadataSchema>;

const VersionsResultSchema = z.object({
  results: z.array(VersionMetadataSchema).default([]),
});

const V1PageVersionSchema = z.object({
  id: z.string(),
  title: z.string(),
  version: z.object({ number: z.number() }),
  body: z.object({
    storage: z.object({ value: z.string() }),
  }),
});

// --- Error sanitization ---

/**
 * Sanitize error messages before they reach the MCP client.
 * Truncates to 500 chars and strips anything resembling credentials.
 * Full error details should be logged to stderr separately.
 */
export function sanitizeError(message: string): string {
  let safe = message.slice(0, 500);
  // Strip Basic auth tokens (base64-encoded credentials)
  safe = safe.replace(/Basic [A-Za-z0-9+/=]{20,}/g, "Basic [REDACTED]");
  // Strip Authorization headers
  safe = safe.replace(/Authorization:\s*\S+/gi, "Authorization: [REDACTED]");
  // Strip Bearer tokens
  safe = safe.replace(/Bearer [A-Za-z0-9._-]{20,}/g, "Bearer [REDACTED]");
  return safe;
}

// --- Error classes ---

export class ConfluenceApiError extends Error {
  status: number;
  /**
   * Raw response body (untruncated) — preserved so callers (e.g. the 409
   * handler in `_rawUpdatePage`) can parse fields like the current page
   * version out of the response. The user-facing message uses
   * `sanitizeError` to truncate, but downstream parsing should use this.
   */
  rawBody: string;
  constructor(status: number, body: string) {
    super(`Confluence API error (${status}): ${sanitizeError(body)}`);
    this.name = "ConfluenceApiError";
    this.status = status;
    this.rawBody = body;
  }
}

export class ConfluenceAuthError extends ConfluenceApiError {}        // 401

/**
 * 410 Gone: Atlassian has removed the endpoint. Reported first for v1 REST
 * endpoints reached through the api.atlassian.com gateway with classic
 * tokens (a scoped token gets 401 from v1 there, live 2026-11-22). A definite
 * answer for THIS request (not applied), and no retry will help, so the
 * message says so instead of echoing a bare status the agent might keep
 * retrying. It must not claim the whole tool call changed nothing: a
 * multi-step write (create_page then its v1 label) can fail on a later step.
 */
/**
 * Gateway mode: Confluence (or the gateway) answered a credentialed request
 * with a redirect. It is never followed: a hop on the same origin keeps the
 * Authorization header and could name another tenant's cloudId, and a 307/308
 * would replay a write body there.
 */
export class ConfluenceRedirectRefusedError extends ConfluenceApiError {
  constructor(status: number, method: string, url: string) {
    super(status, "");
    this.name = "ConfluenceRedirectRefusedError";
    this.message =
      `Confluence ${method} ${endpointPath(url)} answered with a redirect (HTTP ${status}). ` +
      `In gateway mode credentialed requests never follow redirects, so it was not followed.`;
  }
}

export class ConfluenceEndpointRemovedError extends ConfluenceApiError {
  endpoint: string | undefined;
  constructor(status: number, body: string, method?: string, url?: string) {
    super(status, body);
    this.name = "ConfluenceEndpointRemovedError";
    this.endpoint = url ? `${method ?? "GET"} ${endpointPath(url)}` : undefined;
    this.message =
      `Atlassian has removed the Confluence API endpoint this operation uses` +
      (this.endpoint ? ` (${this.endpoint})` : "") +
      ` — HTTP 410 Gone. This request was not applied, but earlier steps of the ` +
      `same tool call may have been (for example a page created before its label), ` +
      `so read the current state before trying again. Retrying will not help: run ` +
      `\`epimethian-mcp upgrade\` for a version that uses the replacement endpoint, ` +
      `or report it at https://github.com/de-otio/epimethian-mcp/issues. ` +
      `Confluence said: ${sanitizeError(body)}`;
  }
}

/** Path of a request URL without host or query (ids only, no credentials). */
function endpointPath(url: string): string {
  try {
    return new URL(url).pathname;
  } catch {
    return url.split("?")[0];
  }
}

export class ConfluencePermissionError extends ConfluenceApiError {}  // 403

export class ConfluenceNotFoundError extends ConfluenceApiError {}    // 404

/**
 * A page-only operation was given the id of a blog post. Subclasses
 * not-found on purpose: every existing `instanceof ConfluenceNotFoundError`
 * catch site keeps failing closed, and callers that want the friendlier
 * message test for this class first.
 */
export class ContentIsBlogPostError extends ConfluenceNotFoundError {
  constructor(
    id: string,
    advice = "blog posts can be read with get_page and get_comments."
  ) {
    const message =
      `id ${id} is a blog post. This tool works on pages only; ${advice}`;
    super(404, message);
    this.name = "ContentIsBlogPostError";
    this.message = message;
  }
}

/**
 * The mirror of ContentIsBlogPostError: a blog-post-only operation was given
 * the id of a page. Also a not-found, so every catch site fails closed.
 */
export class ContentIsPageError extends ConfluenceNotFoundError {
  constructor(id: string, advice = "use update_page to edit a page.") {
    const message =
      `id ${id} is a page, not a blog post. This tool works on blog posts only; ${advice}`;
    super(404, message);
    this.name = "ContentIsPageError";
    this.message = message;
  }
}

/**
 * Best-effort extraction of the current page version from a Confluence
 * 409 response body. The Cloud API does not document a stable shape for
 * the current version in the conflict body; we look for common patterns.
 * Returns `undefined` if no version can be parsed — callers should fall
 * back to a follow-up `getPage` call.
 */
export function parseConflictCurrentVersion(body: string): number | undefined {
  if (!body) return undefined;
  // Try JSON parse first — Cloud sometimes returns
  // { errors: [{ detail: "current version is 7" }] } or similar.
  try {
    const parsed = JSON.parse(body) as unknown;
    const candidates: string[] = [];
    if (parsed && typeof parsed === "object") {
      const obj = parsed as Record<string, unknown>;
      if (typeof obj.message === "string") candidates.push(obj.message);
      if (typeof obj.detail === "string") candidates.push(obj.detail);
      if (Array.isArray(obj.errors)) {
        for (const e of obj.errors) {
          if (e && typeof e === "object") {
            const ee = e as Record<string, unknown>;
            if (typeof ee.title === "string") candidates.push(ee.title);
            if (typeof ee.detail === "string") candidates.push(ee.detail);
            if (typeof ee.message === "string") candidates.push(ee.message);
          }
        }
      }
    }
    for (const text of candidates) {
      const m = text.match(/current\s+version[^\d]{0,20}(\d+)/i)
        ?? text.match(/version\s+(?:is\s+now\s+|is\s+)(\d+)/i)
        ?? text.match(/expected\s+version\s+\d+,?\s+(?:got|but)\s+(\d+)/i);
      if (m) {
        const n = Number(m[1]);
        if (Number.isFinite(n) && n > 0) return n;
      }
    }
  } catch {
    // Not JSON — fall through to a regex against the raw text.
  }
  const m = body.match(/current\s+version[^\d]{0,20}(\d+)/i)
    ?? body.match(/version\s+(?:is\s+now\s+|is\s+)(\d+)/i);
  if (m) {
    const n = Number(m[1]);
    if (Number.isFinite(n) && n > 0) return n;
  }
  return undefined;
}

export class ConfluenceConflictError extends Error {
  /**
   * Current server-side version of the page at the moment the conflict
   * was detected, when known. The handler can use this to retry without a
   * follow-up `get_page` round-trip. `undefined` if the response body
   * could not be parsed and the follow-up `getPage` lookup also failed.
   */
  readonly currentVersion?: number;
  /**
   * The version the caller attempted to write (not bumped). Useful for
   * agent-facing error messages and structured retry logic.
   */
  readonly attemptedVersion?: number;
  readonly pageId: string;

  constructor(pageId: string, opts: { currentVersion?: number; attemptedVersion?: number } = {}) {
    const { currentVersion, attemptedVersion } = opts;
    let message: string;
    if (currentVersion !== undefined && attemptedVersion !== undefined) {
      message =
        `Version conflict: page ${pageId} is at version ${currentVersion}; ` +
        `you sent version ${attemptedVersion}. Call get_page to fetch the latest ` +
        `content, then retry your update with version ${currentVersion}.`;
    } else if (currentVersion !== undefined) {
      message =
        `Version conflict: page ${pageId} is at version ${currentVersion}. ` +
        `Call get_page to fetch the latest content, then retry your update with ` +
        `version ${currentVersion}.`;
    } else {
      message =
        `Version conflict: page ${pageId} has been modified since you last read it. ` +
        `Call get_page to fetch the latest version, then retry your update with the new version number.`;
    }
    super(message);
    this.name = "ConfluenceConflictError";
    this.pageId = pageId;
    this.currentVersion = currentVersion;
    this.attemptedVersion = attemptedVersion;
  }
}

/**
 * A page PUT was rejected with 409 although the page is still at the version
 * the caller sent, so the version check was not the cause. The caller must
 * NOT retry with another version number: the cause is a space policy, not a
 * stale read.
 */
export class ConfluenceUnexpectedConflictError extends Error {
  readonly pageId: string;
  readonly version: number;
  constructor(pageId: string, version: number) {
    super(
      `Confluence rejected the update of page ${pageId} with a conflict (409), but the page is ` +
        `still at version ${version}, the version you sent, so this is not a stale-version ` +
        `conflict. The update was not applied. Retrying with a different version number will ` +
        `not help; check for another page with the same title in the space, the space's ` +
        `approval settings and the page's edit restrictions. If the page was edited moments ` +
        `ago, get_page shows its current state.`
    );
    this.name = "ConfluenceUnexpectedConflictError";
    this.pageId = pageId;
    this.version = version;
  }
}

/**
 * Same situation as ConfluenceUnexpectedConflictError, and the 409 body
 * mentions approval or publishing: the space very likely requires publishing
 * approval for direct edits. The body text is only a hint, so the message
 * says "appears".
 */
export class ConfluenceApprovalRequiredError extends Error {
  readonly pageId: string;
  readonly version: number;
  constructor(pageId: string, version: number) {
    super(
      `Confluence rejected the update of page ${pageId} (409) although the page is still at ` +
        `version ${version}, the version you sent. This space appears to require approval ` +
        `before changes are published, which direct API edits cannot satisfy. The update was ` +
        `not applied and retrying will not help; make the change through the Confluence ` +
        `editor and its approval flow.`
    );
    this.name = "ConfluenceApprovalRequiredError";
    this.pageId = pageId;
    this.version = version;
  }
}

/** Hint only: does a 409 body talk about approval or publishing? */
const APPROVAL_HINT_RE = /\b(approv\w*|publish\w*)\b/i;

/**
 * Raised, before any request is sent, when this process's last write to the
 * page ended with an unknown outcome and the agent has not re-read the page
 * since. Without this, a retry that resolves `version: "current"` would read
 * the already-updated page and apply the same change a second time.
 */
export class PageOutcomeUnknownError extends Error {
  readonly pageId: string;
  constructor(pageId: string) {
    super(
      `An earlier write to page ${pageId} ended without a response, so it may or may not have ` +
        `been applied. Call get_page for the whole page as it is now (a full body: no section, ` +
        `no headings_only, and max_length: 0 if the page is long, because a partial read does not ` +
        `clear this), then decide whether the change is still needed. This write was not sent.`
    );
    this.name = "PageOutcomeUnknownError";
    this.pageId = pageId;
  }
}

/** Drop what an unknown-outcome write may have made stale. */
function noteWriteOutcomeUnknown(
  pageId: string,
  cloudId: string | undefined,
  attemptedVersion?: number
): void {
  pageCache.delete(pageId);
  if (attemptedVersion !== undefined) {
    pageCache.markOutcomeUnknown(pageId, attemptedVersion);
  }
  // Tokens minted against the old content must not authorise a write now.
  if (cloudId !== undefined) invalidateForPage(cloudId, pageId);
}

/**
 * Run a write that targets a page's surrounding state (comment, label, content
 * state, attachment). If it ends with an unknown outcome, drop what the write
 * may have made stale for that page: its cache entry and any confirmation
 * tokens. No version mark: these writes do not carry a page version.
 */
async function guardPageSideWrite<T>(pageId: string, write: () => Promise<T>): Promise<T> {
  try {
    return await write();
  } catch (err) {
    if (err instanceof WriteOutcomeUnknownError) {
      noteWriteOutcomeUnknown(pageId, (await getConfig()).sealedCloudId);
    }
    throw err;
  }
}

/**
 * Parse the body of a 2xx answer to a write. The write was sent and accepted,
 * so an answer that does not match the schema must not read as "not written":
 * it becomes WriteOutcomeUnknownError, which the caller's guard turns into
 * cache and token invalidation and which the mutation log records as unknown.
 */
function parseWriteResponse<S extends z.ZodTypeAny>(
  schema: S,
  raw: unknown,
  method: string,
  url: string
): z.infer<S> {
  try {
    return schema.parse(raw);
  } catch (err) {
    throw new WriteOutcomeUnknownError(method, url, err, "response");
  }
}

// --- HTTP helpers ---

// Every outbound request goes through `sendGuarded` (R1): a timeout, a
// process-wide concurrency cap and, for GET/HEAD only, a bounded retry on
// 429/503 that honours `Retry-After`. The policy decisions live in
// request-policy.ts; this file applies them.
//
// Retry exemptions, deliberately kept: `setContentState` and `resolveComment`
// retry a 409 themselves, because each retry re-reads the version first.
// Nothing else retries a PUT, POST or DELETE.

/**
 * The request timed out or failed AFTER a write was sent, or the response to
 * a write could not be read. The write may have been applied. Never retried
 * automatically: a blind retry could append or replace twice.
 */
export class WriteOutcomeUnknownError extends Error {
  /** Duck-typed by mutation-log's `errorRecord` to stamp `outcome: "unknown"`. */
  readonly outcomeUnknown = true as const;
  readonly method: string;
  constructor(method: string, url: string, cause: unknown, phase: "request" | "response") {
    const reason = isAbortLike(cause)
      ? "timed out"
      : `failed (${sanitizeError(cause instanceof Error ? cause.message : String(cause))})`;
    const what = phase === "request" ? "the request" : "reading the response";
    super(
      `Confluence ${method} ${pathOf(url)}: ${what} ${reason} after the write was sent. ` +
        `The write may have been applied. Check the current state (get_page, or search_pages ` +
        `after a create) before retrying; do not repeat the write blindly.`
    );
    this.name = "WriteOutcomeUnknownError";
    this.method = method;
    this.cause = cause;
  }
}

/** A read (GET/HEAD) hit its timeout. Nothing was written. */
export class ConfluenceTimeoutError extends Error {
  constructor(method: string, url: string, timeoutMs: number) {
    super(
      `Confluence ${method} ${pathOf(url)} timed out after ${Math.round(timeoutMs / 1000)}s. ` +
        `Nothing was changed; try again.`
    );
    this.name = "ConfluenceTimeoutError";
  }
}

/** Path only: the query string can carry titles or CQL. */
function pathOf(url: string): string {
  try {
    return new URL(url).pathname;
  } catch {
    return "(unparseable url)";
  }
}

function isAbortLike(err: unknown): boolean {
  return err instanceof Error && (err.name === "TimeoutError" || err.name === "AbortError");
}

/** Injectable clock, sleep and random for the retry path. */
interface HttpHooks {
  sleep: (ms: number) => Promise<void>;
  random: () => number;
  now: () => number;
}

const defaultHttpHooks = (): HttpHooks => ({
  sleep: (ms) => new Promise((resolve) => setTimeout(resolve, ms)),
  random: Math.random,
  now: Date.now,
});

// Module singletons (mutated only by the test hook below).
let httpHooks: HttpHooks = defaultHttpHooks();
let httpSemaphore = new Semaphore(DEFAULT_MAX_CONCURRENCY, DEFAULT_ACQUIRE_TIMEOUT_MS);

/** Test hook: reset the semaphore and hooks, optionally overriding them. */
export function _resetHttpStateForTests(
  over: Partial<HttpHooks> & { maxConcurrency?: number; acquireTimeoutMs?: number } = {}
): void {
  const { maxConcurrency, acquireTimeoutMs, ...hooks } = over;
  httpHooks = { ...defaultHttpHooks(), ...hooks };
  httpSemaphore = new Semaphore(
    maxConcurrency ?? DEFAULT_MAX_CONCURRENCY,
    acquireTimeoutMs ?? DEFAULT_ACQUIRE_TIMEOUT_MS
  );
}

function apiErrorFor(
  status: number,
  body: string,
  method?: string,
  url?: string
): ConfluenceApiError {
  if (status === 401) return new ConfluenceAuthError(status, body);
  if (status === 410) return new ConfluenceEndpointRemovedError(status, body, method, url);
  if (status === 403) return new ConfluencePermissionError(status, body);
  if (status === 404) return new ConfluenceNotFoundError(status, body);
  return new ConfluenceApiError(status, body);
}

type Step<T> = { done: true; value: T } | { done: false; delayMs: number };

/**
 * Send one request under the policy and hand a 2xx response to `consume`
 * while the concurrency permit is still held, so the body read is covered by
 * both the permit and the timeout.
 *
 * Failure semantics:
 *   - reads: a timeout becomes ConfluenceTimeoutError; other transport errors
 *     propagate unchanged;
 *   - writes: ANY failure after the request was sent (transport error,
 *     timeout, or an unreadable 2xx body) becomes WriteOutcomeUnknownError;
 *   - a non-2xx status is a definite answer and becomes a ConfluenceApiError.
 */
async function sendGuarded<T>(
  url: string,
  init: RequestInit,
  kind: HttpKind,
  consume: (res: Response) => Promise<T>,
  requestBase: string
): Promise<T> {
  const method = (init.method ?? "GET").toUpperCase();
  const isRead = method === "GET" || method === "HEAD";
  const timeoutMs = httpTimeoutMs(kind, process.env.EPIMETHIAN_HTTP_TIMEOUT_MS);

  // Origin (and, in gateway mode, path-prefix) pinning, before anything is sent.
  // Every caller carries the credential, and every base comes from C1, so this
  // only fires if a URL was built some other way (belt and braces).
  // Synchronous on purpose: no await may sit between the caller and the permit.
  assertCredentialedUrl(url, requestBase);
  // Gateway mode (a request base pinned to a path prefix): never follow a
  // redirect automatically. Same-origin hops keep the credential, so a 3xx to
  // another cloudId's prefix would carry it there. Site mode is unchanged.
  const pinnedToPrefix = new URL(requestBase).pathname.replace(/\/+$/, "") !== "";
  const sendInit: RequestInit = pinnedToPrefix ? { ...init, redirect: "manual" } : init;

  for (let attempt = 1; ; attempt++) {
    // The permit covers one attempt and is released before any Retry-After
    // sleep. No request is made while a permit is held.
    const step = await httpSemaphore.run(async (): Promise<Step<T>> => {
      let res: Response;
      try {
        res = await fetch(url, { ...sendInit, signal: AbortSignal.timeout(timeoutMs) });
      } catch (err) {
        if (!isRead) throw new WriteOutcomeUnknownError(method, url, err, "request");
        if (isAbortLike(err)) throw new ConfluenceTimeoutError(method, url, timeoutMs);
        throw err;
      }

      if (pinnedToPrefix && (res.type === "opaqueredirect" || (res.status >= 300 && res.status < 400))) {
        await Promise.resolve(res.body?.cancel?.()).catch(() => {});
        const refused = new ConfluenceRedirectRefusedError(res.status, method, url);
        console.error(`epimethian-mcp: ${refused.message}`);
        // A write that drew a redirect is not known to be unapplied: say so.
        if (!isRead) throw new WriteOutcomeUnknownError(method, url, refused, "response");
        throw refused;
      }

      if (res.ok) {
        try {
          return { done: true, value: await consume(res) };
        } catch (err) {
          if (!isRead) throw new WriteOutcomeUnknownError(method, url, err, "response");
          if (isAbortLike(err)) throw new ConfluenceTimeoutError(method, url, timeoutMs);
          throw err;
        }
      }

      const body = await res.text().catch(() => "");
      console.error(`Confluence API error (${res.status}): ${sanitizeError(body)}`);
      const decision = decideRetry({
        method,
        status: res.status,
        // Fake responses in tests may lack `headers`.
        retryAfterHeader: res.headers?.get("retry-after"),
        attempt,
        nowMs: httpHooks.now(),
        random: httpHooks.random,
      });
      if (decision.retry) return { done: false, delayMs: decision.delayMs };
      // A gateway error on a write (502/504) says the proxy gave up, not that
      // the origin did nothing: the write may have been applied.
      if (!isRead && (res.status === 502 || res.status === 504)) {
        throw new WriteOutcomeUnknownError(method, url, new Error(`HTTP ${res.status}`), "response");
      }
      throw apiErrorFor(res.status, body, method, url);
    });
    if (step.done) return step.value;
    await httpHooks.sleep(step.delayMs);
  }
}

async function confluenceFetch<T>(
  url: string,
  options: RequestInit,
  consume: (res: Response) => Promise<T>
): Promise<T> {
  const cfg = await getConfig();
  const method = (options.method ?? "GET").toUpperCase();
  const kind: HttpKind = method === "GET" || method === "HEAD" ? "read" : "write";
  return sendGuarded(url, { headers: cfg.jsonHeaders, ...options }, kind, consume, requestBaseFor(cfg));
}

/** Send a request and return its parsed JSON body. */
async function confluenceJson(url: string, options: RequestInit = {}): Promise<unknown> {
  return confluenceFetch(url, options, (res) => res.json() as Promise<unknown>);
}

/**
 * Send a request whose response body is not needed (DELETE, label POST, ...).
 * The body is released unread so the socket is freed.
 */
async function confluenceSend(url: string, options: RequestInit = {}): Promise<void> {
  await confluenceFetch(url, options, async (res) => {
    await Promise.resolve(res.body?.cancel?.()).catch(() => {});
  });
}

async function v2Get(
  path: string,
  params?: Record<string, string | number>
): Promise<unknown> {
  const cfg = await getConfig();
  const url = new URL(`${cfg.apiV2}${path}`);
  if (params) {
    for (const [k, v] of Object.entries(params)) {
      url.searchParams.set(k, String(v));
    }
  }
  return confluenceJson(url.toString());
}

async function v2Post(path: string, body: unknown): Promise<unknown> {
  const cfg = await getConfig();
  return confluenceJson(`${cfg.apiV2}${path}`, {
    method: "POST",
    body: JSON.stringify(body),
  });
}

async function v2Put(path: string, body: unknown): Promise<unknown> {
  const cfg = await getConfig();
  return confluenceJson(`${cfg.apiV2}${path}`, {
    method: "PUT",
    body: JSON.stringify(body),
  });
}

async function v2Delete(path: string): Promise<void> {
  const cfg = await getConfig();
  await confluenceSend(`${cfg.apiV2}${path}`, { method: "DELETE" });
}

// --- Public API ---

export async function resolveSpaceId(spaceKey: string): Promise<string> {
  const raw = await v2Get("/spaces", { keys: spaceKey, limit: 1 });
  const data = SpacesResultSchema.parse(raw);
  const space = data.results[0];
  if (!space) throw new Error(`Space '${spaceKey}' not found`);
  return space.id;
}

/**
 * Settle an unknown-outcome mark because the agent has just been shown the
 * COMPLETE page (the caller decides what counts: not a truncated body, a
 * section or an outline). Returns a server-authored note for the read result
 * when a mark was cleared, so the agent is told that an earlier write had an
 * unknown outcome and where the page stands now; undefined when there was no
 * mark.
 *
 * Reads that merely observe the version never clear the mark. A slow write
 * that lands after a read still showed the old version would otherwise be
 * followed by an unguarded `version: "current"` retry that applies it twice.
 * While the page stays at the marked version, writes based on it remain
 * allowed (the version check protects them), so the mark strands nothing.
 */
export function settleOutcomeUnknown(page: PageData): string | undefined {
  const mark = pageCache.getOutcomeUnknown(page.id);
  if (mark === undefined) return undefined;
  pageCache.clearOutcomeUnknown(page.id);
  const now = page.version?.number;
  const state =
    now === undefined
      ? "its current version could not be read"
      : `the page is now at version ${now}`;
  const consequence =
    now === undefined
      ? "check the content before repeating that change"
      : now > mark.attemptedVersion
        ? "so the write may have been applied; check the content below before repeating that change"
        : "so it has not been applied so far, but it could still land late; re-read before relying on that";
  return (
    `[note: an earlier write to this page, based on version ${mark.attemptedVersion}, ended with an ` +
    `unknown outcome; ${state}, ${consequence}.]`
  );
}

// Space id -> key lookups, scoped by tenant URL so a process that is ever
// pointed at a second tenant cannot answer from the first one's cache. Space
// keys are immutable in Confluence Cloud, so entries never expire. Only hits
// are cached: a failed lookup is retried on the next call.
const spaceKeyCache = new Map<string, string>();

/**
 * Resolve a v2 numeric space id to its space key (`GET /spaces/{id}`).
 *
 * v2 page objects carry `spaceId` (a numeric string), never the key, so
 * callers that compare against key-based configuration (the `spaces`
 * allowlist) must resolve through this. Returns undefined when the id is not
 * numeric or the response has no key; API errors propagate so callers fail
 * closed.
 */
export async function getSpaceKeyById(spaceId: string): Promise<string | undefined> {
  // Ids are interpolated into the request path; accept only what the API issues.
  if (!/^\d+$/.test(spaceId)) return undefined;
  const cfg = await getConfig();
  const cacheKey = `${cfg.url}\u0000${spaceId}`;
  const cached = spaceKeyCache.get(cacheKey);
  if (cached !== undefined) return cached;
  const raw = await v2Get(`/spaces/${spaceId}`);
  const space = z.object({ key: z.string() }).parse(raw);
  if (space.key === "") return undefined;
  spaceKeyCache.set(cacheKey, space.key);
  return space.key;
}

/** Testing only. */
export function _resetSpaceKeyCacheForTests(): void {
  spaceKeyCache.clear();
}

/** Testing only: drop the memoised config so the next getConfig() re-resolves credentials. */
export function _resetConfigForTests(): void {
  _config = null;
}

type ContentSegment = "pages" | "blogposts";

/** Ids are interpolated into request paths; accept only what the API issues. */
function assertNumericContentId(id: string): void {
  if (!/^\d+$/.test(id)) {
    throw new Error(`Invalid content id: expected a numeric id.`);
  }
}

function notFoundAsPageOrBlogPost(id: string): ConfluenceNotFoundError {
  const message = `No page or blog post with id ${id} exists, or this account cannot view it.`;
  const err = new ConfluenceNotFoundError(404, message);
  err.message = message;
  return err;
}

/**
 * Fetch one piece of content from `/{segment}/{id}`.
 *
 * Pages go through the page cache exactly as before. Blog posts never touch
 * pageCache, for reads or writes: the cache is keyed by id alone and its
 * entries feed page writes, so a blog body must never be able to sit there.
 */
async function fetchContent(
  segment: ContentSegment,
  id: string,
  includeBody: boolean
): Promise<PageData> {
  const type: ContentType = segment === "blogposts" ? "blogpost" : "page";
  if (!includeBody) {
    const raw = await v2Get(`/${segment}/${id}`, {});
    const data = PageSchema.parse(raw);
    await rememberContentType(id, type);
    return data;
  }
  if (segment === "blogposts") {
    const raw = await v2Get(`/blogposts/${id}`, { "body-format": "storage" });
    const data = PageSchema.parse(raw);
    await rememberContentType(id, type);
    return data;
  }
  const data = await fetchPageWithCache(id);
  await rememberContentType(id, type);
  return data;
}

/**
 * Page-only read. Never returns blog post data: when `/pages/{id}` is a 404,
 * one metadata probe of `/blogposts/{id}` decides between
 * ContentIsBlogPostError (the probe succeeded) and the ORIGINAL pages 404
 * (every other outcome of the probe). The space allowlist relies on this to
 * refuse writes, so the probe can only ever turn a not-found into a more
 * specific not-found.
 */
export async function getPage(
  pageId: string,
  includeBody: boolean
): Promise<PageData> {
  try {
    return await fetchContent("pages", pageId, includeBody);
  } catch (err) {
    if (!(err instanceof ConfluenceNotFoundError)) throw err;
    if (await isReadableBlogPost(pageId)) throw new ContentIsBlogPostError(pageId);
    throw err;
  }
}

/** True only when a metadata GET of `/blogposts/{id}` succeeds and parses. */
async function isReadableBlogPost(id: string): Promise<boolean> {
  if (!/^\d+$/.test(id)) return false;
  try {
    PageSchema.parse(await v2Get(`/blogposts/${id}`, {}));
    return true;
  } catch {
    return false;
  }
}

/**
 * Read a page or, failing that, a blog post with the same id. Only a pages
 * 404 falls through to `/blogposts`; any other pages error is rethrown
 * unchanged. Both 404 → one combined not-found.
 */
export async function getContent(
  id: string,
  includeBody: boolean
): Promise<PageData & { contentType: ContentType }> {
  assertNumericContentId(id);
  try {
    const page = await fetchContent("pages", id, includeBody);
    return { ...page, contentType: "page" };
  } catch (err) {
    if (!(err instanceof ConfluenceNotFoundError)) throw err;
  }
  try {
    const post = await fetchContent("blogposts", id, includeBody);
    return { ...post, contentType: "blogpost" };
  } catch (err) {
    if (err instanceof ConfluenceNotFoundError) throw notFoundAsPageOrBlogPost(id);
    throw err;
  }
}

/** Metadata-only variant of getContent's type decision. No memo. */
export async function resolveContentType(id: string): Promise<ContentType> {
  assertNumericContentId(id);
  try {
    PageSchema.parse(await v2Get(`/pages/${id}`, {}));
    await rememberContentType(id, "page");
    return "page";
  } catch (err) {
    if (!(err instanceof ConfluenceNotFoundError)) throw err;
  }
  try {
    PageSchema.parse(await v2Get(`/blogposts/${id}`, {}));
    await rememberContentType(id, "blogpost");
    return "blogpost";
  } catch (err) {
    if (err instanceof ConfluenceNotFoundError) throw notFoundAsPageOrBlogPost(id);
    throw err;
  }
}

/**
 * A blog post as the blog write path reads it: PageSchema plus `status`,
 * which decides whether an update keeps a draft a draft or publishes it.
 * Separate from PageSchema so page parsing stays exactly as it was.
 */
export const BlogPostSchema = PageSchema.extend({ status: z.string().optional() });
export type BlogPostData = z.infer<typeof BlogPostSchema> & { contentType?: ContentType };

/**
 * Metadata (or body) read of a blog post DRAFT. A post that has never been
 * published may only be returned when `status=draft` is asked for, so the
 * blog write path tries this after a plain `/blogposts/{id}` 404. Never
 * called on the page read path. Errors propagate; callers fail closed.
 */
export async function getDraftBlogPost(id: string, includeBody: boolean): Promise<BlogPostData> {
  assertNumericContentId(id);
  const params: Record<string, string> = { status: "draft" };
  if (includeBody) params["body-format"] = "storage";
  const draft = BlogPostSchema.parse(await v2Get(`/blogposts/${id}`, params));
  await rememberContentType(id, "blogpost");
  return draft;
}

/**
 * Whether a page or blog post id is a never-published blog post draft.
 *
 * The v1 attachment and content-state endpoints look the container up as
 * `current` unless `status=draft` is given, and refuse `status=draft` on
 * published content (probed live), so the status must be known exactly.
 * Not cached: publishing turns a draft into a current post. Same read order
 * as resolveContentSpace: pages, blog posts, then the draft read. Errors
 * propagate, so a failed lookup stops the caller before it writes.
 */
export async function resolveContainerStatus(id: string): Promise<"current" | "draft"> {
  assertNumericContentId(id);
  try {
    PageSchema.parse(await v2Get(`/pages/${id}`, {}));
    await rememberContentType(id, "page");
    return "current";
  } catch (err) {
    if (!(err instanceof ConfluenceNotFoundError)) throw err;
  }
  try {
    const post = BlogPostSchema.parse(await v2Get(`/blogposts/${id}`, {}));
    await rememberContentType(id, "blogpost");
    return post.status === "draft" ? "draft" : "current";
  } catch (err) {
    if (!(err instanceof ConfluenceNotFoundError)) throw err;
  }
  try {
    const draft = await getDraftBlogPost(id, false);
    if (draft.status === "draft") return "draft";
  } catch (err) {
    if (!(err instanceof ConfluenceNotFoundError)) throw err;
  }
  throw notFoundAsPageOrBlogPost(id);
}

/** Options for the v1 calls that name a page or blog post as their container. */
export interface ContainerOptions {
  /** The container is a blog post draft: send `status=draft`. */
  draft?: boolean;
  /**
   * The container's content type, when the caller already knows it. The v2
   * reads route on it (`/pages/...` or `/blogposts/...`); when absent the type
   * comes from the memo or a metadata read of the object (withContentType).
   */
  contentType?: ContentType;
}

/** Add `status=draft` to a v1 container URL when the container is a draft. */
function withContainerStatus(url: string, opts: ContainerOptions | undefined): string {
  if (!opts?.draft) return url;
  const u = new URL(url);
  u.searchParams.set("status", "draft");
  return u.toString();
}

/**
 * Read a blog post for update_blog_post. Never touches pageCache (D6).
 *
 * `/blogposts/{id}` first, then the draft read on a 404. When both are 404
 * and `/pages/{id}` answers, the id is a page: ContentIsPageError, so the
 * agent is pointed at update_page rather than told "not found". Any other
 * outcome of that probe rethrows the original 404.
 */
export async function getBlogPost(
  id: string,
  includeBody: boolean
): Promise<BlogPostData & { contentType: "blogpost" }> {
  assertNumericContentId(id);
  let notFound: ConfluenceNotFoundError;
  try {
    const raw = await v2Get(`/blogposts/${id}`, includeBody ? { "body-format": "storage" } : {});
    const post = { ...BlogPostSchema.parse(raw), contentType: "blogpost" as const };
    await rememberContentType(id, "blogpost");
    return post;
  } catch (err) {
    if (!(err instanceof ConfluenceNotFoundError)) throw err;
    notFound = err;
  }
  try {
    return { ...(await getDraftBlogPost(id, includeBody)), contentType: "blogpost" };
  } catch (err) {
    if (!(err instanceof ConfluenceNotFoundError)) throw err;
  }
  let isPage = false;
  try {
    PageSchema.parse(await v2Get(`/pages/${id}`, {}));
    isPage = true;
  } catch {
    // Probe failed: keep the original not-found.
  }
  if (isPage) throw new ContentIsPageError(id);
  throw notFound;
}

async function fetchPageWithCache(pageId: string): Promise<PageData> {
  // Check if this page is in the cache
  const cached = pageCache.has(pageId);
  if (cached) {
    // Fetch metadata only (no body) to check version
    const raw = await v2Get(`/pages/${pageId}`, {});
    const page = PageSchema.parse(raw);
    const version = page.version?.number ?? 0;
    const body = pageCache.get(pageId, version);
    if (body !== undefined) {
      // Cache hit — inject the cached body into the page data
      return { ...page, body: { storage: { value: body } } };
    }
  }

  // Cache miss or never seen — full fetch
  const raw = await v2Get(`/pages/${pageId}`, { "body-format": "storage" });
  const page = PageSchema.parse(raw);
  const body = page.body?.storage?.value ?? page.body?.value;
  if (body !== undefined) {
    pageCache.set(pageId, page.version?.number ?? 0, body);
  }
  return page;
}

export async function _rawCreatePage(
  spaceId: string,
  title: string,
  body: string,
  parentId?: string,
  clientLabel?: string
): Promise<PageData> {
  return _rawCreateContent("page", spaceId, title, body, { parentId, clientLabel });
}

/**
 * `POST /pages` or `POST /blogposts`. `_rawCreatePage` above is the page
 * wrapper, so create_page's call chain does not change.
 *
 * Blog posts: no parent (the API has none), `status` is `draft` or
 * `current` (published), and the body is never cached: pageCache holds page
 * bodies only (D6 of plans/read-blog-posts.md).
 */
export async function _rawCreateContent(
  type: ContentType,
  spaceId: string,
  title: string,
  body: string,
  opts: { parentId?: string; clientLabel?: string; status?: "current" | "draft" } = {}
): Promise<PageData> {
  const cfg = await getConfig();
  const pageBody = normalizeBodyForSubmit(body);
  const segment = segmentFor(type);

  const versionMsg = buildVersionMessage({
    action: "Created",
    version: __PKG_VERSION__,
    clientLabel: cfg.attribution ? opts.clientLabel : undefined,
  });
  const payload: Record<string, unknown> = {
    title,
    spaceId,
    status: type === "blogpost" ? (opts.status ?? "current") : "current",
    body: {
      representation: "storage",
      value: pageBody,
    },
    version: { message: versionMsg },
  };
  if (type === "page" && opts.parentId) payload.parentId = opts.parentId;
  const raw = await v2Post(`/${segment}`, payload);
  let page: PageData;
  try {
    page = PageSchema.parse(raw);
  } catch (err) {
    // The POST succeeded; an unreadable answer must not read as "not created".
    throw new WriteOutcomeUnknownError("POST", `${cfg.apiV2}/${segment}`, err, "response");
  }

  await rememberContentType(page.id, type);

  // Cache the body we just sent (new pages start at version 1). Pages only.
  if (type === "page") pageCache.set(page.id, page.version?.number ?? 1, pageBody);

  // ensureAttributionLabel is now called by the handler via safeSubmitPage's
  // caller chain so warnings can be surfaced. No call here.

  return page;
}

/** Project page linked from every Confluence version message we write. */
export const EPIMETHIAN_REPO_URL = "https://github.com/de-otio/epimethian-mcp";

/** Confluence rejects version messages longer than this. */
const VERSION_MESSAGE_MAX = 500;

/**
 * Build the Confluence version message ("version comment") for a create or
 * update. Every message names the Epimethian version and links the repo:
 *
 *   Created by Epimethian v6.1.0 (https://github.com/de-otio/epimethian-mcp)
 *   Fixed typo (Claude Code via Epimethian v6.1.0, https://github.com/...)
 *
 * The result never exceeds Confluence's 500-char limit. When it would, the
 * caller-supplied message is shortened (ending in "…") so the attribution,
 * the link and any `[destructive: ...]` suffix survive intact.
 */
export function buildVersionMessage(opts: {
  action: "Created" | "Updated";
  version: string;
  clientLabel?: string;
  message?: string;
  destructiveFlags?: string[];
}): string {
  const tag = `Epimethian v${opts.version}`;
  const suffix =
    opts.destructiveFlags && opts.destructiveFlags.length > 0
      ? ` [destructive: ${opts.destructiveFlags.join(", ")}]`
      : "";

  let head: string;
  let tail: string;
  if (opts.message) {
    head = opts.message;
    tail = opts.clientLabel
      ? ` (${opts.clientLabel} via ${tag}, ${EPIMETHIAN_REPO_URL})`
      : ` (via ${tag}, ${EPIMETHIAN_REPO_URL})`;
  } else {
    head = "";
    tail = opts.clientLabel
      ? `${opts.action} by ${opts.clientLabel} (via ${tag}, ${EPIMETHIAN_REPO_URL})`
      : `${opts.action} by ${tag} (${EPIMETHIAN_REPO_URL})`;
  }
  tail += suffix;

  const room = VERSION_MESSAGE_MAX - tail.length;
  if (head.length > room) {
    let cut = room > 1 ? head.slice(0, room - 1) : "";
    // Never leave half of a surrogate pair (an emoji cut in two).
    if (/[\uD800-\uDBFF]$/.test(cut)) cut = cut.slice(0, -1);
    head = cut ? `${cut}…` : "";
  }
  const full = head + tail;
  // Only reachable with an absurd flag list; hard cap as the last resort.
  return full.length > VERSION_MESSAGE_MAX ? full.slice(0, VERSION_MESSAGE_MAX) : full;
}

export interface RawUpdateOptions {
  title: string;
  body?: string;
  version: number;
  versionMessage?: string;
  previousBody?: string;
  clientLabel?: string;
  /**
   * Track C3: when non-empty, a `[destructive: ...]` suffix is appended
   * to the Confluence version message so the Confluence UI's own history
   * view shows which destructive flags were in effect — no dependency on
   * the local mutation log.
   */
  destructiveFlags?: string[];
  /**
   * Blog posts only: the status to write. `draft` keeps a draft a draft,
   * `current` publishes it (or keeps a published post published). Pages
   * always send `current`.
   */
  status?: "current" | "draft";
  /**
   * Blog posts only: the status the post had when it was read. A draft
   * keeps its version number on every write, including the publish.
   */
  fromStatus?: "current" | "draft";
}

export async function _rawUpdatePage(
  pageId: string,
  opts: RawUpdateOptions
): Promise<{ page: PageData; newVersion: number }> {
  return _rawUpdateContent("page", pageId, opts);
}

/**
 * `PUT /pages/{id}` or `PUT /blogposts/{id}`, with the same version message,
 * outcome-unknown and 409 handling for both. `_rawUpdatePage` above is the
 * page wrapper, so update_page's call chain does not change.
 *
 * Blog posts: the 409 re-read goes to `/blogposts/{id}`; nothing is written
 * to pageCache (no body, no snapshot); and `PUT /blogposts/{id}` requires a
 * body, so a title-only update re-sends `previousBody` unchanged.
 */
export async function _rawUpdateContent(
  type: ContentType,
  pageId: string,
  opts: RawUpdateOptions
): Promise<{ page: PageData; newVersion: number }> {
  const cfg = await getConfig();
  const segment = segmentFor(type);
  const isPage = type === "page";
  // A blog post draft has no version history: Confluence refuses any number
  // but the one it has (1), both for a draft edit and for the first publish
  // ("Version number must be 1 when publishing a blogpost for the first
  // time"). Everything else is the usual version + 1.
  const keepsVersion = !isPage && opts.fromStatus === "draft";
  const newVersion = keepsVersion ? opts.version : opts.version + 1;

  // C3: destructive-flag metadata goes into the message so Confluence's
  // version history records it too; the builder keeps it within 500 chars.
  const versionMessage = buildVersionMessage({
    action: "Updated",
    version: __PKG_VERSION__,
    clientLabel: cfg.attribution ? opts.clientLabel : undefined,
    message: opts.versionMessage,
    destructiveFlags: opts.destructiveFlags,
  });

  // Compute the cleaned body ONCE — avoids double-execution of
  // stripAttributionFooter which could diverge if regex state drifts.
  // A blog post PUT requires a body: a title-only update re-sends the
  // current one unchanged.
  const bodyToSend = opts.body || (isPage ? undefined : opts.previousBody);
  const pageBody = bodyToSend
    ? normalizeBodyForSubmit(bodyToSend)
    : undefined;

  const payload: Record<string, unknown> = {
    id: pageId,
    status: isPage ? "current" : (opts.status ?? "current"),
    title: opts.title,
    version: { number: newVersion, message: versionMessage },
  };
  if (pageBody !== undefined) {
    payload.body = {
      representation: "storage",
      value: pageBody,
    };
  }

  // R1: after a write whose outcome is unknown, refuse a write based on a
  // newer version until the agent has re-read the page. A write based on the
  // marked version itself stays allowed: if the earlier write landed, the
  // version check rejects this one with a 409.
  const unknownMark = pageCache.getOutcomeUnknown(pageId);
  if (unknownMark && opts.version > unknownMark.attemptedVersion) {
    throw new PageOutcomeUnknownError(pageId);
  }

  // Pre-write snapshot for recovery (pages only: no blog bodies in pageCache)
  if (isPage && opts.previousBody !== undefined) {
    pageCache.setSnapshot(pageId, opts.version, opts.previousBody);
  }

  let raw: unknown;
  try {
    raw = await v2Put(`/${segment}/${pageId}`, payload);
  } catch (err) {
    if (err instanceof WriteOutcomeUnknownError) {
      noteWriteOutcomeUnknown(pageId, cfg.sealedCloudId, opts.version);
      throw err;
    }
    if (err instanceof ConfluenceApiError && err.status === 409) {
      // C2: best-effort extraction of the current server version so the
      // caller can retry without an extra get_page round-trip.
      let currentVersion = parseConflictCurrentVersion(err.rawBody);
      // S7: a body-parsed version equal to the one the caller sent is
      // ambiguous (a stale conflict would report a newer one), so confirm it
      // with a fresh read. Also the fallback when the body has no version.
      if (currentVersion === undefined || currentVersion === opts.version) {
        try {
          const refresh = await v2Get(`/${segment}/${pageId}`, {});
          const parsed = PageSchema.parse(refresh);
          currentVersion = parsed.version?.number ?? currentVersion;
        } catch {
          // Swallow — currentVersion stays as parsed (possibly undefined).
        }
      }
      // S7: the page is still at the version the caller sent, yet the PUT
      // (version + 1) got a 409. That is not a stale-version conflict, so
      // never suggest "retry with version N". The body text is only a hint.
      if (currentVersion === opts.version) {
        throw APPROVAL_HINT_RE.test(err.rawBody)
          ? new ConfluenceApprovalRequiredError(pageId, opts.version)
          : new ConfluenceUnexpectedConflictError(pageId, opts.version);
      }
      throw new ConfluenceConflictError(pageId, {
        currentVersion,
        attemptedVersion: opts.version,
      });
    }
    throw err;
  }
  let page: PageData;
  try {
    page = PageSchema.parse(raw);
  } catch (err) {
    // The PUT returned 2xx; an unreadable answer must not read as "not written".
    noteWriteOutcomeUnknown(pageId, cfg.sealedCloudId, opts.version);
    throw new WriteOutcomeUnknownError("PUT", `${cfg.apiV2}/${segment}/${pageId}`, err, "response");
  }

  // The write is confirmed, so any earlier unknown outcome is settled.
  pageCache.clearOutcomeUnknown(pageId);

  // Cache the body we just sent (reuse pre-computed pageBody). Pages only.
  if (isPage && pageBody !== undefined) {
    pageCache.set(pageId, newVersion, pageBody);
  }

  // ensureAttributionLabel is now called by the handler via safeSubmitPage's
  // caller chain so warnings can be surfaced. No call here.

  // Blog posts report the version Confluence assigned, not a computed one.
  return { page, newVersion: isPage ? newVersion : (page.version?.number ?? newVersion) };
}

/**
 * Delete a Confluence page.
 *
 * If `expectedVersion` is provided (Track B1), the current page version is
 * fetched first and compared — mismatch throws ConfluenceConflictError so
 * stale-context agent loops cannot delete pages that were edited since
 * their last read.
 *
 * When `expectedVersion` is omitted, the legacy path (no version check) is
 * taken; handler-level opt-out gates this via
 * EPIMETHIAN_LEGACY_DELETE_WITHOUT_VERSION.
 */
export async function deletePage(
  pageId: string,
  expectedVersion?: number,
): Promise<void> {
  if (expectedVersion !== undefined) {
    let page: unknown;
    try {
      page = await v2Get(`/pages/${pageId}`, {});
    } catch (err) {
      // A blog post id: point at delete_blog_post instead of "not found".
      // The probe can only turn this not-found into a more specific one.
      if (err instanceof ConfluenceNotFoundError && (await isReadableBlogPost(pageId))) {
        throw new ContentIsBlogPostError(pageId, "use delete_blog_post to delete a blog post.");
      }
      throw err;
    }
    const parsed = PageSchema.parse(page);
    const actualVersion = parsed.version?.number;
    if (actualVersion !== undefined && actualVersion !== expectedVersion) {
      throw new ConfluenceConflictError(pageId, {
        currentVersion: actualVersion,
        attemptedVersion: expectedVersion,
      });
    }
  }
  try {
    await v2Delete(`/pages/${pageId}`);
  } catch (err) {
    if (err instanceof WriteOutcomeUnknownError) {
      // No mark: a later write to a deleted page 404s, and a page that
      // survived is an ordinary page. Only drop what may now be stale.
      noteWriteOutcomeUnknown(pageId, (await getConfig()).sealedCloudId);
    }
    throw err;
  }
  pageCache.delete(pageId);
}

/**
 * Delete a published blog post: `DELETE /blogposts/{id}` with no query
 * parameters, which moves the post to the space trash, where a space admin
 * can restore it. `purge` is never sent, so this cannot remove a post
 * permanently.
 *
 * Drafts are refused: Confluence deletes a draft permanently (`draft=true`),
 * with no trash. Posts already in the trash, or in any other state, are
 * refused too. A page id fails with ContentIsPageError before any write.
 *
 * `expectedVersion` is required: the post is read first and a mismatch throws
 * ConfluenceConflictError, as deletePage does for pages.
 */
export async function deleteBlogPost(
  blogPostId: string,
  expectedVersion: number,
): Promise<void> {
  await assertDeletableBlogPost(blogPostId, expectedVersion);
  try {
    await v2Delete(`/blogposts/${blogPostId}`);
  } catch (err) {
    if (err instanceof WriteOutcomeUnknownError) {
      noteWriteOutcomeUnknown(blogPostId, (await getConfig()).sealedCloudId);
    }
    throw err;
  }
}

/**
 * What archive_and_delete records about a page or blog post. Read straight
 * from v2 (never pageCache), body in storage format. Fields Confluence may
 * omit are optional; the caller decides what is required.
 */
export const ArchiveInfoSchema = z.object({
  id: z.string(),
  title: z.string(),
  status: z.string().optional(),
  spaceId: z.string().optional(),
  parentId: z.string().nullable().optional(),
  authorId: z.string().optional(),
  createdAt: z.string().optional(),
  version: z
    .object({
      number: z.number(),
      createdAt: z.string().optional(),
      authorId: z.string().optional(),
    })
    .optional(),
  body: z.object({ storage: z.object({ value: z.string() }).optional() }).optional(),
  _links: z.object({ webui: z.string().optional(), base: z.string().optional() }).optional(),
});
export type ArchiveInfo = z.infer<typeof ArchiveInfoSchema>;

export async function getArchiveInfo(
  id: string,
  type: ContentType,
  includeBody: boolean
): Promise<ArchiveInfo> {
  assertNumericContentId(id);
  const raw = await v2Get(`/${segmentFor(type)}/${id}`, includeBody ? { "body-format": "storage" } : {});
  return ArchiveInfoSchema.parse(raw);
}

/** Whether a page has at least one direct child of any kind. */
export async function pageHasChildren(pageId: string): Promise<boolean> {
  assertNumericContentId(pageId);
  return (await getPageChildren(pageId, 1)).length > 0;
}

/**
 * The read-only checks of deleteBlogPost: the id is a blog post (not a page),
 * it is published, and it is at `expectedVersion`. Throws otherwise; never
 * writes. The handler calls it before asking the user, so nobody is asked to
 * approve a delete that would be refused; deleteBlogPost repeats it just
 * before the write.
 */
export async function assertDeletableBlogPost(
  blogPostId: string,
  expectedVersion: number,
): Promise<void> {
  let post: BlogPostData;
  try {
    post = await getBlogPost(blogPostId, false);
  } catch (err) {
    if (err instanceof ContentIsPageError) {
      throw new ContentIsPageError(blogPostId, "use delete_page to delete a page.");
    }
    throw err;
  }
  if (post.status !== "current") {
    throw new Error(
      post.status === "draft"
        ? `Blog post ${blogPostId} is an unpublished draft. Confluence deletes drafts ` +
          `permanently (no trash), so delete_blog_post refuses them. Nothing was deleted.`
        : `Blog post ${blogPostId} is not published (status: ${post.status ?? "unknown"}). ` +
          `delete_blog_post only moves published posts to the trash. Nothing was deleted.`
    );
  }
  const actualVersion = post.version?.number;
  if (actualVersion === undefined) {
    throw new Error(
      `Could not read the current version of blog post ${blogPostId}. Nothing was deleted.`
    );
  }
  if (actualVersion !== expectedVersion) {
    throw new ConfluenceConflictError(blogPostId, {
      currentVersion: actualVersion,
      attemptedVersion: expectedVersion,
    });
  }
}

/**
 * One page or blog post from `/rest/api/search`, normalised. Every field
 * except `id` and `type` is tenant data or optional server metadata; the
 * caller decides what is fenced.
 */
export interface SearchHit {
  readonly id: string;
  readonly title: string;
  readonly type: "page" | "blogpost";
  readonly spaceKey?: string;
  readonly version?: { readonly number: number; readonly when?: string; readonly by?: string };
  /** Result-level `lastModified` (ISO, whole seconds). */
  readonly lastModified?: string;
  readonly excerpt?: string;
}

const SearchContentSchema = z.object({
  // Content ids are numeric; anything else is not used in a request path.
  id: z.string().regex(/^\d{1,32}$/),
  title: z.string(),
  type: z.string().optional().catch(undefined),
  space: z
    .object({ key: z.string() })
    .optional()
    .catch(undefined),
  version: z
    .object({
      number: z.number(),
      when: z.string().optional().catch(undefined),
      by: z
        .object({ displayName: z.string().optional().catch(undefined) })
        .optional()
        .catch(undefined),
    })
    .optional()
    .catch(undefined),
});

const SearchHitSchema = z.object({
  content: SearchContentSchema,
  lastModified: z.string().optional().catch(undefined),
  excerpt: z.string().optional().catch(undefined),
});

/**
 * Raw `/rest/api/search` result -> SearchHit; "other" for a result that is
 * not a page or blog post; "unreadable" for one that does not parse.
 */
function normaliseSearchResult(r: unknown): SearchHit | "other" | "unreadable" {
  const wrapped = r && typeof r === "object" && "content" in r ? r : { content: r };
  const rawType = (wrapped as { content?: { type?: unknown } }).content?.type;
  if (typeof rawType === "string" && rawType !== "page" && rawType !== "blogpost") return "other";
  const parsed = SearchHitSchema.safeParse(wrapped);
  if (!parsed.success) return "unreadable";
  const { content, lastModified, excerpt } = parsed.data;
  const type = content.type ?? "page";
  if (type !== "page" && type !== "blogpost") return "other";
  const v = content.version;
  const by = v?.by?.displayName;
  return {
    id: content.id,
    title: content.title,
    type,
    ...(content.space ? { spaceKey: content.space.key } : {}),
    ...(v
      ? {
          version: {
            number: v.number,
            ...(v.when !== undefined ? { when: v.when } : {}),
            ...(by !== undefined ? { by } : {}),
          },
        }
      : {}),
    ...(lastModified !== undefined ? { lastModified } : {}),
    ...(excerpt !== undefined ? { excerpt } : {}),
  };
}

export const MAX_SEARCH_REQUESTS = 10;

/**
 * Resolve a `_links.next` value to a URL that is provably safe to follow with
 * credentials, or null (credentials must never leave the pinned request base:
 * the tenant origin in site mode, the sealed gateway prefix in gateway mode).
 */
function resolveSearchNext(next: unknown, requestBase: string): string | null {
  return resolveNextLink(next, requestBase);
}

export async function searchContent(
  cql: string,
  opts: { limit: number; expandVersion: boolean },
): Promise<{ hits: readonly SearchHit[]; more: boolean; unreadable: number; totalSize?: number }> {
  const cfg = await getConfig();
  const hits: SearchHit[] = [];
  let more = false;
  let unreadable = 0;
  let totalSize: number | undefined;
  let url: string | null = null;

  for (let request = 0; request < MAX_SEARCH_REQUESTS; request++) {
    if (url === null) {
      const first = new URL(`${requireV1(cfg, "search.cql")}/search`);
      first.searchParams.set("cql", cql);
      first.searchParams.set("limit", String(Math.min(opts.limit - hits.length, 100)));
      first.searchParams.set(
        "expand",
        opts.expandVersion ? "content.space,content.version" : "content.space",
      );
      url = first.toString();
    }
    const raw = (await confluenceJson(url)) as any;
    if (request === 0 && typeof raw?.totalSize === "number" && Number.isFinite(raw.totalSize)) {
      totalSize = raw.totalSize;
    }
    if (!Array.isArray(raw?.results)) {
      // An empty list would read as "nothing changed"; fail loudly instead.
      throw new Error("Unexpected search response: no results array.");
    }
    const results: unknown[] = raw.results;
    let usable = 0;
    for (const r of results) {
      const hit = normaliseSearchResult(r);
      if (hit === "unreadable") unreadable++;
      if (typeof hit === "string") continue;
      usable++;
      if (hits.length >= opts.limit) {
        more = true; // results beyond the limit were dropped
        break;
      }
      hits.push(hit);
    }
    const next = raw?._links?.next;
    const hasNext = next !== undefined && next !== null && next !== "";
    if (hits.length >= opts.limit) {
      more = more || hasNext;
      break;
    }
    if (!hasNext) break;
    if (results.length > 0 && usable === 0) {
      // A whole page of comments or attachments: stop rather than scan up to
      // MAX_SEARCH_REQUESTS pages for nothing. More may exist, so say so.
      more = true;
      break;
    }
    const resolved = resolveSearchNext(next, requestBaseFor(cfg));
    if (resolved === null || request === MAX_SEARCH_REQUESTS - 1) {
      more = true; // unsafe link or request cap: cannot prove completeness
      break;
    }
    url = resolved;
  }
  return { hits, more, unreadable, ...(totalSize !== undefined ? { totalSize } : {}) };
}

export async function searchPages(
  cql: string,
  limit: number
): Promise<PageData[]> {
  const { hits } = await searchContent(cql, { limit, expandVersion: false });
  return hits.map((h) => ({
    id: h.id,
    title: h.title,
    ...(h.spaceKey ? { space: { key: h.spaceKey } } : {}),
    ...(h.version ? { version: { number: h.version.number } } : {}),
    ...(h.excerpt !== undefined ? { excerpt: h.excerpt } : {}),
  }));
}

export async function listPages(
  spaceId: string,
  limit: number,
  status: string
): Promise<PageData[]> {
  const raw = await v2Get("/pages", {
    "space-id": spaceId,
    limit,
    status,
  });
  return PagesResultSchema.parse(raw).results;
}

/**
 * One item under a page. `direct-children` returns every content type that
 * can sit in the page tree (page, folder, whiteboard, database, embed), not
 * just pages, so callers must look at `type` before treating an id as a page.
 */
const ChildContentSchema = z.object({
  id: z.string(),
  // An untitled whiteboard or embed must not fail the whole listing.
  title: z.string().nullish().transform((t) => t ?? ""),
  type: z.string().nullish().transform((t) => t ?? "page"),
});
export type ChildContent = z.infer<typeof ChildContentSchema>;

const ChildContentResultSchema = z.object({
  results: z.array(ChildContentSchema).default([]),
});

/**
 * Direct children of a page, in tree order. Uses
 * `GET /pages/{id}/direct-children`; the older `/pages/{id}/children` is
 * deprecated in the v2 spec and returns pages only, so folders went missing.
 */
export async function getPageChildren(
  pageId: string,
  limit: number
): Promise<ChildContent[]> {
  const raw = await v2Get(`/pages/${pageId}/direct-children`, { limit });
  return ChildContentResultSchema.parse(raw).results;
}

export async function getSpaces(
  limit: number,
  type?: string
): Promise<SpaceData[]> {
  const params: Record<string, string | number> = { limit };
  if (type) params.type = type;
  const raw = await v2Get("/spaces", params);
  return SpacesResultSchema.parse(raw).results;
}

export async function getPageByTitle(
  spaceId: string,
  title: string,
  includeBody: boolean
): Promise<PageData | undefined> {
  const params: Record<string, string | number> = {
    "space-id": spaceId,
    title,
    limit: 1,
  };
  if (includeBody) params["body-format"] = "storage";
  const raw = await v2Get("/pages", params);
  return PagesResultSchema.parse(raw).results[0];
}

// --- User search ---

export interface UserResult {
  accountId: string;
  displayName: string;
  email: string;
}

const UserSchema = z.object({
  user: z.object({
    accountId: z.string(),
    displayName: z.string(),
    email: z.string().optional().default(""),
  }),
});

const UserSearchResultSchema = z.object({
  results: z.array(UserSchema).default([]),
});

/**
 * Escape a value for use inside a double-quoted CQL string literal.
 * Backslashes must be escaped before quotes, or a trailing `\` in the input
 * would consume the escape added for the closing quote.
 */
export function escapeCqlString(value: string): string {
  return value.replace(/\\/g, "\\\\").replace(/"/g, '\\"');
}

/**
 * Search for Confluence/Atlassian users by name, display name, or email substring.
 * Uses the v1 CQL user search endpoint. Returns at most `limit` matches.
 */
export async function searchUsers(
  query: string,
  limit = 10
): Promise<UserResult[]> {
  const cfg = await getConfig();
  const url = new URL(`${requireV1(cfg, "users.byName")}/search/user`);
  url.searchParams.set("cql", `user.fullname~"${escapeCqlString(query)}"`);
  url.searchParams.set("limit", String(Math.min(limit, 10)));
  const raw = await confluenceJson(url.toString());
  const data = UserSearchResultSchema.parse(raw);
  return data.results.map((r) => ({
    accountId: r.user.accountId,
    displayName: r.user.displayName,
    email: r.user.email,
  }));
}

// --- Page search by title and space key ---

export interface PageLinkResult {
  contentId: string;
  url: string;
  spaceKey: string;
  title: string;
}

/**
 * Search for a Confluence page by exact title within a space (identified by key).
 * Uses CQL via the v1 search endpoint. Returns all matches (caller decides ambiguity policy).
 */
export async function searchPagesByTitle(
  title: string,
  spaceKey: string
): Promise<PageLinkResult[]> {
  const cql = `title="${escapeCqlString(title)}" AND space.key="${escapeCqlString(spaceKey)}" AND type=page`;
  const cfg = await getConfig();
  const url = new URL(`${requireV1(cfg, "search.cql")}/search`);
  url.searchParams.set("cql", cql);
  url.searchParams.set("limit", "10");
  url.searchParams.set("expand", "space");
  const raw = (await confluenceJson(url.toString())) as any;

  const results: PageLinkResult[] = [];
  for (const r of raw.results ?? []) {
    const content = r.content ?? r;
    const id = content.id as string | undefined;
    const pageTitle = (content.title ?? r.title) as string | undefined;
    const spaceObj = content.space ?? r.space;
    const key = (spaceObj?.key ?? spaceKey) as string;
    const links = content._links ?? r._links ?? {};
    // Human links come from the site URL; in gateway mode never from a response.
    const base: string =
      (cfg.apiMode === "gateway" ? undefined : links.base) ?? cfg.url + "/wiki";
    const webui: string = links.webui ?? "";
    if (!id || !pageTitle) continue;
    results.push({
      contentId: id,
      url: webui ? `${base}${webui}` : `${cfg.url}/wiki/spaces/${key}/pages/${id}`,
      spaceKey: key,
      title: pageTitle,
    });
  }
  return results;
}

// --- v2 list reads: content-type routing and cursor pagination ---

// Content type by id, scoped by tenant URL like the space-key cache. Learned
// ONLY from authoritative answers: a successful read of the object itself
// (`GET /pages/{id}` or `/blogposts/{id}`, via fetchContent, resolveContentType,
// resolveContainerStatus, getDraftBlogPost) or a create. Never from a
// sub-collection (`/pages/{id}/attachments`, `/labels`, `/versions`): such an
// endpoint has been seen to answer 200 with an empty list for an id that is
// not a page, which would route a blog post's reads to an empty page listing.
// An id's type never changes (ids are unique across pages and blog posts), so
// entries never expire. The memo only routes v2 reads.
const contentTypeMemo = new Map<string, ContentType>();

async function rememberContentType(id: string, type: ContentType): Promise<void> {
  const cfg = await getConfig();
  contentTypeMemo.set(`${cfg.url}\u0000${id}`, type);
}

async function recallContentType(id: string): Promise<ContentType | undefined> {
  const cfg = await getConfig();
  return contentTypeMemo.get(`${cfg.url}\u0000${id}`);
}

/** Testing only. */
export function _resetContentTypeMemoForTests(): void {
  contentTypeMemo.clear();
}

/**
 * Run a v2 read against `/pages/{id}/...` or `/blogposts/{id}/...` (contract C3).
 *
 * The type comes from the `type` argument, else the memo, else
 * `resolveContentType` (a metadata read of the object itself, which also
 * fills the memo; both 404 → one combined not-found). Exactly one request
 * path is then used for `read`. A sub-collection answering 200 is never taken
 * as proof of the type and teaches the memo nothing (see the memo comment):
 * an unknown id costs one metadata read first, never a wrong-but-plausible
 * empty list. A not-found from `read` itself is passed through unchanged:
 * the object exists, so it is not reported as a missing page or blog post.
 */
async function withContentType<T>(
  id: string,
  type: ContentType | undefined,
  read: (type: ContentType) => Promise<T>
): Promise<T> {
  assertNumericContentId(id);
  const known = type ?? (await recallContentType(id)) ?? (await resolveContentType(id));
  return read(known);
}

/** Pages followed per list read: bounds the work a hostile or buggy cursor chain can cause. */
export const MAX_V2_LIST_PAGES = 20;
/** v2 list endpoints cap `limit` at 250. */
const V2_MAX_PAGE_SIZE = 250;

const V2NextLinkSchema = z.object({ next: z.string().nullish() });

/**
 * Walk a v2 list by cursor.
 *
 * Stops once `wanted` items are in hand (or at the end of the list, or at
 * MAX_V2_LIST_PAGES). `moreAvailable` is true whenever the list continues past
 * what was returned, so callers that must see everything can refuse to decide.
 * A cursor that fails `resolveV2NextLink` (another origin, path prefix or
 * endpoint) throws: credentials are never sent to it and the list is never
 * silently cut short.
 */
async function walkV2List<T>(
  path: string,
  params: Record<string, string | number>,
  itemSchema: z.ZodType<T>,
  wanted: number | "all"
): Promise<{ items: T[]; moreAvailable: boolean }> {
  const cfg = await getConfig();
  const first = new URL(`${cfg.apiV2}${path}`);
  for (const [k, v] of Object.entries(params)) first.searchParams.set(k, String(v));
  const pageSchema = z.object({
    results: z.array(itemSchema).default([]),
    _links: V2NextLinkSchema.nullish(),
  });
  const items: T[] = [];
  let url = first.toString();
  for (let page = 0; page < MAX_V2_LIST_PAGES; page++) {
    const parsed = pageSchema.parse(await confluenceJson(url));
    items.push(...parsed.results);
    const next = parsed._links?.next;
    if (next === undefined || next === null || next === "") return { items, moreAvailable: false };
    if (wanted !== "all" && items.length >= wanted) return { items, moreAvailable: true };
    const resolved = resolveV2NextLink(next, cfg.apiV2, first.toString());
    if (resolved === null) {
      throw new Error(
        "Refusing to follow a pagination link that does not stay on this Confluence API; " +
          "the list was not read to the end."
      );
    }
    url = resolved;
  }
  return { items, moreAvailable: true };
}

const V2AttachmentSchema = z.object({
  id: z.string(),
  title: z.string(),
  /** `current`, `archived`, `trashed`, ... Lists default to current+archived. */
  status: z.string().optional(),
  mediaType: z.string().optional(),
  fileSize: z.number().optional(),
  downloadLink: z.string().optional(),
  version: z.object({ number: z.number().int().positive() }).optional(),
});

/**
 * Drop every attachment the answer marks as not current. The list requests ask
 * for `status=current` (v2 attachment lists otherwise return archived files as
 * well); this is the defensive second check, so an archived file can never be
 * the target of a new version. An item without `status` is kept: the server
 * was asked for current items only.
 */
function currentOnly<T extends { status?: string }>(items: readonly T[]): T[] {
  return items.filter((a) => a.status === undefined || a.status === "current");
}

/** Map a v2 attachment to the v1-shaped `AttachmentData` the tools already consume. */
function v2AttachmentToData(a: z.infer<typeof V2AttachmentSchema>): AttachmentData {
  return {
    id: a.id,
    title: a.title,
    ...(a.version ? { version: { number: a.version.number } } : {}),
    ...(a.fileSize !== undefined || a.mediaType !== undefined
      ? {
          extensions: {
            ...(a.fileSize !== undefined ? { fileSize: a.fileSize } : {}),
            ...(a.mediaType !== undefined ? { mediaType: a.mediaType } : {}),
          },
        }
      : {}),
    ...(a.downloadLink !== undefined ? { _links: { download: a.downloadLink } } : {}),
  };
}

export async function getAttachments(
  pageId: string,
  limit: number,
  container?: ContainerOptions
): Promise<AttachmentData[]> {
  if (container?.draft) {
    // A never-published blog post draft is only reachable through v1 with
    // `status=draft`; v2's attachment list has no draft status. Stays v1.
    const cfg = await getConfig();
    const url = new URL(`${requireV1(cfg, "attachments.read")}/content/${pageId}/child/attachment`);
    url.searchParams.set("limit", String(limit));
    url.searchParams.set("expand", "version");
    url.searchParams.set("status", "draft");
    const raw = await confluenceJson(url.toString());
    return AttachmentsResultSchema.parse(raw).results;
  }
  const pageSize = Math.min(Math.max(Math.trunc(limit), 1), V2_MAX_PAGE_SIZE);
  const { items } = await withContentType(pageId, container?.contentType, (type) =>
    walkV2List(
      `/${segmentFor(type)}/${pageId}/attachments`,
      { status: "current", limit: pageSize },
      V2AttachmentSchema,
      Math.max(Math.trunc(limit), 1)
    )
  );
  return currentOnly(items).slice(0, Math.max(Math.trunc(limit), 1)).map(v2AttachmentToData);
}

// --- Attachment lookup and new versions ---

/** Confluence page ids are numeric; anything else must not reach a URL path. */
const PAGE_ID_RE = /^\d{1,20}$/;
/** Attachment ids are numeric, with an `att` prefix in v1 answers. */
const ATTACHMENT_ID_RE = /^(att)?\d{1,20}$/;

function assertPageId(pageId: string): void {
  if (!PAGE_ID_RE.test(pageId)) {
    throw new Error(`Invalid page id: expected digits only.`);
  }
}

export interface AttachmentInfo {
  id: string;
  title: string;
  /** Undefined only when Confluence omitted it despite `expand=version`. */
  version?: number;
  fileSize?: number;
  mediaType?: string;
}

function toAttachmentInfo(a: AttachmentData): AttachmentInfo {
  return {
    id: a.id,
    title: a.title,
    version: a.version?.number,
    fileSize: a.extensions?.fileSize,
    mediaType: a.extensions?.mediaType,
  };
}

export interface AttachmentLookup {
  /** The current attachment whose title equals `filename` exactly, or null. */
  exact: AttachmentInfo | null;
  /** Current attachments whose title equals `filename` ignoring case, but not exactly. */
  near: AttachmentInfo[];
}

/**
 * The attachments whose title equals `name` exactly (case-sensitive).
 *
 * The server's `filename` filter is only a narrowing step: it has matched
 * loosely (v1 ignores case) and its behaviour may differ between APIs, so the
 * decision is always made here, on the title, with `===`.
 */
export function exactAttachmentMatches<T extends { title: string }>(
  attachments: readonly T[],
  name: string
): T[] {
  return attachments.filter((a) => a.title === name);
}

/**
 * Find a page's current attachment by its exact title.
 *
 * v2: the page's whole CURRENT attachment list is read (`status=current`,
 * every cursor page) and both answers are computed here: `exact` with `===`,
 * `near` as equal ignoring case but not exactly. No `filename=` filter is
 * sent: its case semantics are the server's and have differed between APIs,
 * and a case-sensitive filter would hide `A.drawio` from a lookup of
 * `a.drawio` (so an overwrite would create a second file, and the draw.io
 * preview guard would miss `X.drawio.PNG`). An update must never pick a file
 * the caller did not name (`a.drawio` must not match `a.drawio.bak` or
 * `A.drawio`). No exact match is "not found"; more than one is refused, never
 * resolved by taking the first.
 *
 * If the list cannot be read to the end the lookup throws instead of deciding.
 *
 * A blog post draft keeps the v1 lookup (`status=draft` has no v2 equivalent);
 * v1's `filename` filter ignores case, and the decision is still made here.
 */
export async function findAttachmentByName(
  pageId: string,
  filename: string,
  container?: ContainerOptions
): Promise<AttachmentLookup> {
  assertPageId(pageId);
  let all: AttachmentInfo[];
  if (container?.draft) {
    const cfg = await getConfig();
    const url = new URL(`${requireV1(cfg, "attachments.read")}/content/${pageId}/child/attachment`);
    url.searchParams.set("filename", filename);
    url.searchParams.set("expand", "version");
    url.searchParams.set("limit", "25");
    url.searchParams.set("status", "draft");
    const raw = await confluenceJson(url.toString());
    all = AttachmentsResultSchema.parse(raw).results.map(toAttachmentInfo);
    if (all.length >= 25 && exactAttachmentMatches(all, filename).length === 0) {
      // A full page of case-variants without the exact name: the exact match
      // could be on a later page, so "absent" cannot be trusted.
      throw new Error(
        `Confluence returned ${all.length} attachments whose names match "${filename}" ignoring case; ` +
          `refusing to decide that the exact name is absent.`
      );
    }
  } else {
    const walked = await withContentType(pageId, container?.contentType, (type) =>
      walkV2List(
        `/${segmentFor(type)}/${pageId}/attachments`,
        { status: "current", limit: V2_MAX_PAGE_SIZE },
        V2AttachmentSchema,
        "all"
      )
    );
    if (walked.moreAvailable) {
      throw new Error(
        `The attachment list for page ${pageId} is too long to read to the end; ` +
          `refusing to decide whether "${filename}" is present or unique.`
      );
    }
    all = currentOnly(walked.items).map((a) => toAttachmentInfo(v2AttachmentToData(a)));
  }
  const exact = exactAttachmentMatches(all, filename);
  if (exact.length > 1) {
    // Confluence keeps attachment titles unique per page; two exact matches
    // mean the answer cannot be trusted to pick one.
    throw new Error(
      `Confluence returned ${exact.length} attachments with the same name on page ${pageId}; refusing to choose one.`
    );
  }
  // Near: the same name ignoring case, never the exact name itself.
  const folded = filename.toLowerCase();
  return {
    exact: exact[0] ?? null,
    near: all.filter((a) => a.title !== filename && a.title.toLowerCase() === folded),
  };
}

const UploadedAttachmentSchema = z.object({
  id: z.string(),
  title: z.string(),
  version: z.object({ number: z.number().int().positive() }).optional(),
  extensions: z.object({ fileSize: z.number().optional() }).optional(),
});

/**
 * The `/data` endpoint is documented to answer with the attachment itself;
 * some deployments wrap it in `{ results: [...] }` like the create endpoint.
 * Accept either, and require exactly one attachment.
 */
const UploadVersionResultSchema = z.union([
  z.object({ results: z.array(UploadedAttachmentSchema).length(1) }),
  UploadedAttachmentSchema,
]);

export interface UploadedVersion {
  id: string;
  title: string;
  /** The version Confluence assigned; undefined when its answer omitted it. */
  version?: number;
  fileSize?: number;
}

/**
 * Upload new bytes as the next version of an existing attachment.
 *
 * Uses `POST /content/{pageId}/child/attachment/{attachmentId}/data`, which is
 * keyed by attachment id: it can only add a version to that attachment and
 * can never create a new file, unlike `PUT /child/attachment` (create or
 * update). `minorEdit=false` keeps the change visible: watchers are notified.
 *
 * Never retried. A failure after the request was sent, an unreadable answer,
 * or an answer about a different attachment is WriteOutcomeUnknownError: the
 * new version may exist.
 */
export async function uploadAttachmentVersion(
  pageId: string,
  attachmentId: string,
  fileData: Buffer | Uint8Array,
  filename: string,
  comment?: string,
  container?: ContainerOptions
): Promise<UploadedVersion> {
  assertPageId(pageId);
  if (!ATTACHMENT_ID_RE.test(attachmentId)) {
    throw new Error(`Invalid attachment id: expected digits, optionally prefixed with "att".`);
  }
  const cfg = await getConfig();
  const form = new FormData();
  form.append("file", new Blob([new Uint8Array(fileData)]), filename);
  form.append("minorEdit", "false");
  if (comment) form.append("comment", comment);

  const dataUrl = withContainerStatus(
    `${requireV1(cfg, "attachments.upload")}/content/${pageId}/child/attachment/${attachmentId}/data`,
    container
  );
  // An upload is a write like a page update: it counts against the budget.
  writeBudget.consume();
  return guardPageSideWrite(pageId, async () => {
    const parsed = parseWriteResponse(
      UploadVersionResultSchema,
      await sendGuarded(
        dataUrl,
        {
          method: "POST",
          headers: {
            Authorization: cfg.authHeader,
            "X-Atlassian-Token": "nocheck",
          },
          body: form,
        },
        "transfer",
        (res) => res.json() as Promise<unknown>,
        requestBaseFor(cfg)
      ),
      "POST",
      dataUrl
    );
    const att = "results" in parsed ? parsed.results[0]! : parsed;
    const bare = (id: string) => id.replace(/^att/, "");
    if (bare(att.id) !== bare(attachmentId)) {
      throw new WriteOutcomeUnknownError(
        "POST",
        dataUrl,
        new Error(`the answer names attachment ${att.id}, not ${attachmentId}`),
        "response"
      );
    }
    return {
      id: att.id,
      title: att.title,
      version: att.version?.number,
      fileSize: att.extensions?.fileSize,
    };
  });
}

// --- Attachment download ---

/**
 * Ceiling on a single attachment download, in bytes.
 *
 * Attachments are unbounded in principle; without a cap one call could fill
 * the disk. The ceiling is enforced at three points, deliberately: the
 * `download_attachment` handler refuses on `meta.fileSize` before calling
 * down here at all, `downloadAttachmentBytes` repeats that check so the
 * guarantee holds for any other caller, and the streaming read enforces it a
 * third time against a server that under-reports `fileSize` or omits it.
 */
export const MAX_ATTACHMENT_DOWNLOAD_BYTES = 10 * 1024 * 1024;

/** Redirect hops followed before giving up (Confluence normally uses one). */
const MAX_DOWNLOAD_REDIRECTS = 5;

const AttachmentMetadataSchema = z.object({
  id: z.string(),
  title: z.string(),
  mediaType: z.string().optional(),
  fileSize: z.number().optional(),
  downloadLink: z.string().optional(),
  pageId: z.string().optional(),
  blogPostId: z.string().optional(),
  customContentId: z.string().optional(),
});

export type AttachmentMetadata = z.infer<typeof AttachmentMetadataSchema>;

/** Raised when an attachment exceeds `MAX_ATTACHMENT_DOWNLOAD_BYTES`. */
export class AttachmentTooLargeError extends Error {
  readonly bytes: number;
  readonly limit: number;
  constructor(attachmentId: string, bytes: number) {
    super(
      `Attachment ${attachmentId} is ${bytes} bytes, above the ` +
        `${MAX_ATTACHMENT_DOWNLOAD_BYTES}-byte download limit. ` +
        `Fetch it outside the MCP server if you genuinely need it.`
    );
    this.name = "AttachmentTooLargeError";
    this.bytes = bytes;
    this.limit = MAX_ATTACHMENT_DOWNLOAD_BYTES;
  }
}

/**
 * Fetch an attachment's metadata by attachment id.
 *
 * Uses v2 `/attachments/{id}`: it is keyed by attachment id (which is what
 * `get_attachments` hands the agent) and returns `downloadLink`, `fileSize`,
 * `mediaType` and the parent `pageId` in one call. The v1 endpoint is keyed by
 * *page*, so it cannot serve an id-only lookup, and `/content/{id}` needs an
 * extra `expand` round-trip to reach the container.
 */
export async function getAttachmentMetadata(
  attachmentId: string
): Promise<AttachmentMetadata> {
  const raw = await v2Get(`/attachments/${encodeURIComponent(attachmentId)}`);
  return AttachmentMetadataSchema.parse(raw);
}

/**
 * Turn a `downloadLink` into an absolute URL against the configured site.
 *
 * Confluence has returned this field in several shapes across versions: a
 * path rooted at the `/wiki` context (`/download/attachments/...`), a path
 * already carrying the context (`/wiki/download/...`), or an absolute URL.
 * Build from the request base (`requestBaseFor(cfg)`, the site URL in site
 * mode) rather than concatenating onto an API base — the download servlet
 * does not live under `/rest/api` or `/api/v2`. The result must pass
 * `isCredentialedUrl` against the request base: the same origin in site mode,
 * the same origin AND the sealed `/ex/confluence/{cloudId}/` prefix in gateway
 * mode (so a link naming another cloudId, or `api.atlassian.com` without the
 * prefix, is refused).
 *
 * An absolute link pointing anywhere else is refused: the caller would have
 * to decide whether to forward credentials, and the safe answer there is to
 * not follow an unexpected host (or tenant) at all.
 */
export function resolveDownloadUrl(downloadLink: string, requestBase: string): string {
  const absolute = /^https?:\/\//i.test(downloadLink);
  let resolved: string;
  if (absolute) {
    resolved = new URL(downloadLink).toString();
  } else if (downloadLink.startsWith("/wiki/")) {
    resolved = `${requestBase}${downloadLink}`;
  } else if (downloadLink.startsWith("/")) {
    resolved = `${requestBase}/wiki${downloadLink}`;
  } else {
    resolved = `${requestBase}/wiki/${downloadLink}`;
  }
  if (!isCredentialedUrl(resolved, requestBase)) {
    const where = absolute ? new URL(downloadLink).origin : "a location outside the configured request base";
    throw new Error(
      `Refusing to download from ${where}, which is not the configured Confluence site.`
    );
  }
  return resolved;
}

/**
 * Fetch the bytes of an attachment described by `meta`.
 *
 * Deliberately does not go through `confluenceFetch`: that helper sets
 * `Content-Type: application/json` and treats any non-2xx as an error, and
 * this request must handle redirects itself. It still obeys the R1 policy by
 * hand: one transfer-length timeout for the whole download, and a concurrency
 * permit held per hop and through the body read. No automatic retry: a 429
 * surfaces as an error. Confluence redirects downloads
 * to a media host whose URL carries its own signed token — forwarding the
 * `Authorization` header there would leak the site credentials to a different
 * origin, so the header is dropped the moment the hop leaves the site origin.
 *
 * The body is consumed as bytes, never as JSON, and is never logged.
 */
export async function downloadAttachmentBytes(
  meta: AttachmentMetadata
): Promise<Buffer> {
  const cfg = await getConfig();
  if (!meta.downloadLink) {
    throw new Error(
      `Attachment ${meta.id} has no download link; it may have been deleted or archived.`
    );
  }

  if (
    meta.fileSize !== undefined &&
    meta.fileSize > MAX_ATTACHMENT_DOWNLOAD_BYTES
  ) {
    throw new AttachmentTooLargeError(meta.id, meta.fileSize);
  }

  const requestBase = requestBaseFor(cfg);
  let url = resolveDownloadUrl(meta.downloadLink, requestBase);
  // Latched, not recomputed: once the chain has left the pinned request base the
  // credential stays off for every remaining hop. Recomputing per hop would
  // re-attach it on a site → third-party → site chain, which is exactly the
  // shape an open redirect would take.
  let credentialed = true;
  const timeoutMs = httpTimeoutMs("transfer", process.env.EPIMETHIAN_HTTP_TIMEOUT_MS);
  // One timeout for the whole download, redirects and body included.
  const signal = AbortSignal.timeout(timeoutMs);

  try {
    for (let hop = 0; hop <= MAX_DOWNLOAD_REDIRECTS; hop++) {
      // The permit covers one hop; the final hop keeps it through the body read.
      const outcome = await httpSemaphore.run(
        async (): Promise<{ bytes: Buffer } | { next: string; credentialed: boolean }> => {
          const current: Response = await fetch(url, {
            headers: credentialed ? { Authorization: cfg.authHeader } : {},
            redirect: "manual",
            signal,
          });
          const isRedirect = current.status >= 300 && current.status < 400;
          const location = isRedirect ? current.headers.get("location") : null;
          if (!location) return { bytes: await readDownloadResponse(current, meta) };
          // A 3xx under `redirect: "manual"` may still carry a body. Release it
          // rather than leaking the socket for the rest of the chain.
          await current.body?.cancel().catch(() => {});
          const next = new URL(location, url);
          return {
            next: next.toString(),
            credentialed: credentialed && isCredentialedUrl(next.toString(), requestBase),
          };
        }
      );
      if ("bytes" in outcome) return outcome.bytes;
      url = outcome.next;
      credentialed = outcome.credentialed;
    }
  } catch (err) {
    if (isAbortLike(err)) throw new ConfluenceTimeoutError("GET", url, timeoutMs);
    throw err;
  }

  throw new Error(
    `Too many redirects while downloading attachment ${meta.id}.`
  );
}

/** Validate a final download response and read its bytes under the size ceiling. */
async function readDownloadResponse(
  res: Response,
  meta: AttachmentMetadata
): Promise<Buffer> {
  if (!res.ok) {
    // Error bodies are text, not the attachment payload. sanitizeError
    // truncates and strips any credential material before it reaches a log.
    const body = await res.text();
    console.error(`Confluence API error (${res.status}): ${sanitizeError(body)}`);
    throw apiErrorFor(res.status, body);
  }

  const declared = Number(res.headers.get("content-length"));
  if (Number.isFinite(declared) && declared > MAX_ATTACHMENT_DOWNLOAD_BYTES) {
    throw new AttachmentTooLargeError(meta.id, declared);
  }

  const reader = res.body?.getReader?.();
  if (!reader) {
    // No stream available (e.g. a stubbed Response in tests) — fall back to
    // buffering, then apply the same ceiling.
    const buf = Buffer.from(await res.arrayBuffer());
    if (buf.byteLength > MAX_ATTACHMENT_DOWNLOAD_BYTES) {
      throw new AttachmentTooLargeError(meta.id, buf.byteLength);
    }
    return buf;
  }

  const chunks: Uint8Array[] = [];
  let total = 0;
  for (;;) {
    const { done, value } = await reader.read();
    if (done) break;
    if (!value) continue;
    total += value.byteLength;
    if (total > MAX_ATTACHMENT_DOWNLOAD_BYTES) {
      await reader.cancel();
      throw new AttachmentTooLargeError(meta.id, total);
    }
    chunks.push(value);
  }
  return Buffer.concat(chunks);
}

// --- Version history ---

/** v2 version-list item. `authorId` is an account id; names come from users-bulk. */
const V2VersionSchema = z.object({
  number: z.number(),
  createdAt: z.string(),
  message: z.string().nullish(),
  minorEdit: z.boolean().nullish(),
  authorId: z.string().nullish(),
});

/** Version pages are capped at 200 per request; the complete-walk fallback uses them all. */
const V2_VERSION_PAGE_SIZE = 200;

// Account id -> display name, scoped by tenant URL like the space-key cache so
// a process ever pointed at a second tenant cannot answer from the first one's
// cache. Only hits are cached: a failed lookup is retried on the next call.
const userNameCache = new Map<string, string>();

/** Testing only. */
export function _resetUserNameCacheForTests(): void {
  userNameCache.clear();
}

const UsersBulkSchema = z.object({
  results: z
    .array(
      z.object({
        accountId: z.string(),
        displayName: z.string().nullish(),
        publicName: z.string().nullish(),
      })
    )
    .default([]),
});

/** Account ids are safe to send in a JSON body when they look like what Atlassian issues. */
const ACCOUNT_ID_RE = /^[A-Za-z0-9:_-]{1,128}$/;
const USERS_BULK_MAX = 100;

/**
 * Resolve account ids to display names with `POST /users-bulk` (one request per
 * 100 distinct uncached ids). NEVER throws: a failed or partial lookup just
 * leaves ids out of the map, and the caller shows the account id instead.
 * Reading history must not depend on being allowed to read user profiles.
 */
async function resolveAccountNames(accountIds: readonly string[]): Promise<Map<string, string>> {
  const names = new Map<string, string>();
  try {
    const cfg = await getConfig();
    const wanted: string[] = [];
    for (const id of new Set(accountIds)) {
      if (!ACCOUNT_ID_RE.test(id)) continue;
      const cached = userNameCache.get(`${cfg.url}\u0000${id}`);
      if (cached !== undefined) names.set(id, cached);
      else wanted.push(id);
    }
    for (let i = 0; i < wanted.length; i += USERS_BULK_MAX) {
      const chunk = wanted.slice(i, i + USERS_BULK_MAX);
      try {
        const data = UsersBulkSchema.parse(await v2Post("/users-bulk", { accountIds: chunk }));
        for (const u of data.results) {
          // Only names for ids we asked about: the answer is never trusted to add keys.
          if (!chunk.includes(u.accountId)) continue;
          const name = (u.displayName ?? u.publicName ?? "").trim();
          if (name === "") continue;
          names.set(u.accountId, name);
          userNameCache.set(`${cfg.url}\u0000${u.accountId}`, name);
        }
      } catch (err) {
        console.error(
          `epimethian-mcp: warning - author name lookup failed; showing account ids instead ` +
            `(${sanitizeError(err instanceof Error ? err.message : String(err))})`
        );
      }
    }
  } catch {
    // Config or cache trouble: fall through with whatever was resolved.
  }
  return names;
}

function strictlyNewestFirst(numbers: readonly number[]): boolean {
  for (let i = 1; i < numbers.length; i++) if (!(numbers[i - 1]! > numbers[i]!)) return false;
  return numbers.length >= 2;
}

/**
 * Version history of a page or blog post, NEWEST FIRST (v2 `/versions`).
 *
 * The result is always sorted by version number, descending, whatever order
 * the server used, and holds at most `limit` entries. When the server's order
 * cannot be seen to be newest-first on a list that continues past the first
 * answer, the whole list is read before truncating: taking the first `limit`
 * of an oldest-first list would present the oldest versions as the latest.
 *
 * v2 gives `authorId` only. Names come from one deduplicated, per-tenant
 * cached users-bulk lookup; if it fails the entry shows the account id
 * (`by.nameResolved === false`) and the read still succeeds.
 */
export async function getPageVersions(
  pageId: string,
  limit: number,
  type?: ContentType
): Promise<VersionMetadata[]> {
  const want = Math.max(Math.trunc(limit), 1);
  const pageSize = Math.min(want, V2_VERSION_PAGE_SIZE);
  const read = (wanted: number | "all", size: number) =>
    withContentType(pageId, type, (t) =>
      walkV2List(`/${segmentFor(t)}/${pageId}/versions`, { limit: size }, V2VersionSchema, wanted)
    );

  let walked = await read(want, pageSize);
  if (walked.moreAvailable && !strictlyNewestFirst(walked.items.map((v) => v.number))) {
    walked = await read("all", V2_VERSION_PAGE_SIZE);
    if (walked.moreAvailable) {
      throw new Error(
        `The version list for page ${pageId} is too long to read to the end, so its newest versions cannot be identified.`
      );
    }
  }
  const newest = [...walked.items].sort((a, b) => b.number - a.number).slice(0, want);
  const names = await resolveAccountNames(
    newest.flatMap((v) => (v.authorId ? [v.authorId] : []))
  );
  // Truncate messages (untrusted user content)
  return newest.map((v) => {
    const accountId = v.authorId ?? "";
    const resolved = accountId !== "" ? names.get(accountId) : undefined;
    return {
      number: v.number,
      by: {
        // Unresolved: the account id stands in for the name (anonymous: placeholder).
        displayName: resolved ?? (accountId !== "" ? accountId : "unknown user"),
        accountId,
        ...(accountId !== "" ? { nameResolved: resolved !== undefined } : {}),
      },
      when: v.createdAt,
      message: (v.message ?? "").slice(0, 500),
      minorEdit: v.minorEdit ?? false,
    };
  });
}

/**
 * A historical read that cannot be shown to be the requested version of the
 * requested content. Thrown instead of returning a body: a wrong historical
 * body would become a silent no-op diff or, through `revert_page`, a wrong
 * write. Never recovered by falling back to the current body.
 */
export class HistoricalReadMismatchError extends Error {
  readonly contentId: string;
  readonly requestedVersion: number;
  constructor(contentId: string, requestedVersion: number, reason: string) {
    super(
      `Refusing to use the historical read of ${contentId} at version ${requestedVersion}: ${reason}. ` +
        `Nothing was changed.`
    );
    this.name = "HistoricalReadMismatchError";
    this.contentId = contentId;
    this.requestedVersion = requestedVersion;
  }
}

const V2HistoricalSchema = z.object({
  id: z.string(),
  title: z.string(),
  version: z.object({ number: z.number() }),
  body: z.object({
    storage: z.object({ representation: z.string(), value: z.string() }),
  }),
});

function assertHistoricalVersionNumber(version: number): void {
  if (!Number.isInteger(version) || version < 1) {
    throw new Error("Invalid version: expected a positive whole number.");
  }
}

/**
 * Storage body of a page or blog post at `version`, from v2
 * `/{pages|blogposts}/{id}?version=N&body-format=storage`.
 *
 * FAIL CLOSED. The answer is used only when ALL of these hold; otherwise
 * HistoricalReadMismatchError:
 *   - it parses, with a body (a missing body is not an empty page);
 *   - the content id is the one asked for;
 *   - `version.number === version` (a server that ignores `?version=` answers
 *     with the current version, which would otherwise pass as the old one);
 *   - the body representation is `storage`.
 * There is no fallback to the current body.
 */
export async function getHistoricalStorage(
  id: string,
  type: ContentType,
  version: number
): Promise<{ title: string; rawBody: string; version: number }> {
  assertNumericContentId(id);
  assertHistoricalVersionNumber(version);
  const raw = await v2Get(`/${segmentFor(type)}/${id}`, {
    version,
    "body-format": "storage",
  });
  const parsed = V2HistoricalSchema.safeParse(raw);
  if (!parsed.success) {
    throw new HistoricalReadMismatchError(id, version, "the answer has no storage body");
  }
  const data = parsed.data;
  if (data.id !== id) {
    throw new HistoricalReadMismatchError(id, version, "the answer is about different content");
  }
  if (data.version.number !== version) {
    throw new HistoricalReadMismatchError(
      id,
      version,
      `the answer is version ${data.version.number}, not the requested version`
    );
  }
  if (data.body.storage.representation !== "storage") {
    throw new HistoricalReadMismatchError(
      id,
      version,
      `the body is in "${data.body.storage.representation}" representation, not storage`
    );
  }
  return { title: data.title, rawBody: data.body.storage.value, version: data.version.number };
}

function versionNotFound(id: string, type: ContentType, version: number): ConfluenceNotFoundError {
  const what = type === "blogpost" ? "blog post" : "page";
  const message =
    `Version ${version} of ${what} ${id} was not found, or this account cannot view it. ` +
    `Use get_page_versions to list the versions that exist.`;
  const err = new ConfluenceNotFoundError(404, message);
  err.message = message;
  return err;
}

async function fetchV2VersionBody(
  pageId: string,
  version: number,
  type?: ContentType
): Promise<{ title: string; rawBody: string; version: number }> {
  const result = await withContentType(pageId, type, async (t) => {
    try {
      return await getHistoricalStorage(pageId, t, version);
    } catch (err) {
      // The object itself was found (its type is known), so a 404 here is
      // about the version, not about the page or blog post.
      if (err instanceof ConfluenceNotFoundError) throw versionNotFound(pageId, t, version);
      throw err;
    }
  });
  // Cached only after every assertion passed.
  pageCache.setVersioned(pageId, version, result.rawBody, "v2");
  return result;
}

/**
 * Historical body, title and version number.
 *
 * `source` picks the API (default v2). It is part of the cache key, so a body
 * read from one API is never reused for, or diffed against, the other.
 * `revert_page` passes the source from `revertHistoricalSource`.
 */
export async function getPageVersionBody(
  pageId: string,
  version: number,
  opts?: { source?: HistoricalSource; type?: ContentType }
): Promise<{ title: string; rawBody: string; version: number }> {
  const source = opts?.source ?? "v2";
  const cached = pageCache.getVersioned(pageId, version, source);
  if (cached !== undefined) {
    // Body is cached; a lightweight metadata fetch supplies the title (pages and blog posts).
    const meta = await getContent(pageId, false);
    return { title: meta.title, rawBody: cached, version };
  }
  return source === "v1"
    ? fetchV1VersionBody(pageId, version)
    : fetchV2VersionBody(pageId, version, opts?.type);
}

/**
 * Storage body of a page or blog post at `version`. Unlike
 * `getPageVersionBody`, a cache hit costs no request (no title lookup). v2,
 * with the same fail-closed assertions; works for blog posts.
 */
export async function getVersionStorage(pageId: string, version: number): Promise<string> {
  const cached = pageCache.getVersioned(pageId, version, "v2");
  if (cached !== undefined) return cached;
  return (await fetchV2VersionBody(pageId, version)).rawBody;
}

/**
 * v1 historical read. Used by `revert_page` in site mode until the parity
 * probe allows v2 (see historical-source.ts). Asserts the version number like
 * the v2 path does.
 */
async function fetchV1VersionBody(
  pageId: string,
  version: number
): Promise<{ title: string; rawBody: string; version: number }> {
  assertNumericContentId(pageId);
  assertHistoricalVersionNumber(version);
  const cfg = await getConfig();
  const url = new URL(`${requireV1(cfg, "versions.read")}/content/${pageId}`);
  url.searchParams.set("version", String(version));
  url.searchParams.set("expand", "body.storage,version");
  const raw = await confluenceJson(url.toString());
  const data = V1PageVersionSchema.parse(raw);
  if (data.version.number !== version) {
    throw new HistoricalReadMismatchError(
      pageId,
      version,
      `the answer is version ${data.version.number}, not the requested version`
    );
  }
  const rawBody = data.body.storage.value;

  // Cache the raw body for reuse by diff
  pageCache.setVersioned(pageId, version, rawBody, "v1");

  return { title: data.title, rawBody, version: data.version.number };
}

export async function uploadAttachment(
  pageId: string,
  fileData: Buffer | Uint8Array,
  filename: string,
  comment?: string,
  container?: ContainerOptions
): Promise<{ title: string; id: string; fileSize?: number; version?: number }> {
  // Attachments only available via v1 REST API
  const cfg = await getConfig();
  const form = new FormData();
  form.append("file", new Blob([new Uint8Array(fileData)]), filename);
  if (comment) form.append("comment", comment);

  const attachUrl = withContainerStatus(
    `${requireV1(cfg, "attachments.upload")}/content/${pageId}/child/attachment`,
    container
  );
  // POST: a transfer-length timeout, the shared permit, and no automatic
  // retry (a repeated upload would add a second copy or version). A failure
  // after the request was sent surfaces as WriteOutcomeUnknownError.
  writeBudget.consume();
  const data = await guardPageSideWrite(pageId, async () =>
    parseWriteResponse(
      UploadResultSchema,
      await sendGuarded(
        attachUrl,
        {
          method: "POST",
          headers: {
            Authorization: cfg.authHeader,
            "X-Atlassian-Token": "nocheck",
          },
          body: form,
        },
        "transfer",
        (res) => res.json() as Promise<unknown>,
        requestBaseFor(cfg)
      ),
      "POST",
      attachUrl
    )
  );
  const att = data.results[0];
  if (!att) throw new Error("Attachment uploaded but no details returned.");
  return {
    title: att.title,
    id: att.id,
    fileSize: att.extensions?.fileSize,
    version: att.version?.number,
  };
}

// --- Attribution ---

const ATTRIBUTION_LABEL = "epimethian-edited";
const LEGACY_ATTRIBUTION_LABEL = "epimethian-managed";

/**
 * Ensure the page carries the current attribution label and not the legacy one.
 *
 * Returns `{}` on success, `{ warning }` when the token lacks permission to
 * manage labels (403 / ConfluencePermissionError), and re-throws on any other
 * error (e.g. 500 – a genuine infrastructure failure should not be masked).
 *
 * Track G: callers collect the warning and surface it through appendWarnings.
 */
export async function ensureAttributionLabel(
  pageId: string
): Promise<{ warning?: string }> {
  // Gateway mode: labels need the v1 API, so the attribution label is skipped
  // SILENTLY (decided for 7.6.0: no opt-in flag, no per-write warning). The
  // version comment still carries the attribution.
  const cfg = await getConfig();
  if (!capabilitiesFor(cfg.apiMode)["attribution.label"]) return {};
  try {
    await addLabels(pageId, [ATTRIBUTION_LABEL]);
    // Best-effort cleanup of the legacy label. The label read is v2 and cannot
    // see a never-published blog post draft; failing to read it must not turn
    // a write that already succeeded into an error. The legacy label is only
    // ever removed by its exact name.
    let labels: LabelData[] = [];
    try {
      labels = await getLabels(pageId);
    } catch (readErr) {
      if (!(readErr instanceof ConfluenceNotFoundError || readErr instanceof ConfluencePermissionError)) {
        throw readErr;
      }
    }
    if (labels.some((l) => l.name === LEGACY_ATTRIBUTION_LABEL)) {
      await removeLabel(pageId, LEGACY_ATTRIBUTION_LABEL);
    }
    return {};
  } catch (err) {
    if (err instanceof ConfluencePermissionError) {
      return {
        warning:
          `Could not apply 'epimethian-edited' label (permission denied). ` +
          `Provenance label is missing for page ${pageId}.`,
      };
    }
    throw err;
  }
}

/**
 * Strip legacy attribution footers from page bodies.
 * Retained for cleanup of pages written by older versions that appended
 * a visible footer. New versions no longer add a footer — attribution
 * lives in Confluence version messages instead.
 */
function stripAttributionFooter(body: string): string {
  return body
    .replace(
      /<!--\s*epimethian-attribution-start\s*-->[\s\S]*?<!--\s*epimethian-attribution-end\s*-->/g,
      ""
    )
    .replace(
      // Also strip bare (unmarked) attribution paragraphs — these appear
      // when an agent copies page content from get_page and passes it
      // back to update_page without removing the footer.
      // Use (?:(?!<\/p>)[\s\S])*? instead of [\s\S]*? to prevent crossing
      // </p> boundaries — without this, the match spans from the first <p>
      // in the document to the attribution link, wiping the entire body.
      /<p[^>]*>(?:(?!<\/p>)[\s\S])*?<a\s[^>]*href="https:\/\/github\.com\/de-otio\/epimethian-mcp"[^>]*>(?:<em>)?Epimethian(?:<\/em>)?<\/a>(?:(?!<\/p>)[\s\S])*?<\/p>/gi,
      ""
    )
    .trimEnd();
}

/**
 * Shared body normalization used by both `_rawCreatePage`/`_rawUpdatePage`
 * (before submitting) and `safeSubmitPage` (for the byte-identical
 * short-circuit). The two call sites MUST normalise via the same function
 * so the comparison is meaningful — if they diverge, the short-circuit
 * could incorrectly short-circuit (false negative) or falsely PUT a
 * no-op (false positive).
 */
export function normalizeBodyForSubmit(body: string): string {
  return stripAttributionFooter(toStorageFormat(body));
}

export async function getLabels(pageId: string, type?: ContentType): Promise<LabelData[]> {
  const { items, moreAvailable } = await withContentType(pageId, type, (t) =>
    walkV2List(`/${segmentFor(t)}/${pageId}/labels`, { limit: V2_MAX_PAGE_SIZE }, LabelSchema, "all")
  );
  if (moreAvailable) {
    throw new Error(`The label list for page ${pageId} is too long to read to the end.`);
  }
  return items;
}

export async function addLabels(
  pageId: string,
  labels: string[]
): Promise<void> {
  const cfg = await getConfig();
  const labelUrl = `${requireV1(cfg, "labels.write")}/content/${pageId}/label`;
  await guardPageSideWrite(pageId, () =>
    confluenceSend(labelUrl, {
      method: "POST",
      body: JSON.stringify(labels.map((name) => ({ prefix: "global", name }))),
    })
  );
}

export async function removeLabel(
  pageId: string,
  label: string
): Promise<void> {
  const cfg = await getConfig();
  const url = new URL(`${requireV1(cfg, "labels.write")}/content/${pageId}/label`);
  url.searchParams.set("name", label);
  await guardPageSideWrite(pageId, () => confluenceSend(url.toString(), { method: "DELETE" }));
}

// --- Site settings (default locale) ---

/**
 * Cache of site default-locale probes keyed by tenant base URL.
 * Stores the in-flight Promise so concurrent callers share one request.
 * Value resolves to a lowercase language subtag (e.g. "de") or undefined
 * if the probe failed or returned nothing usable.
 */
const _siteLocaleCache = new Map<string, Promise<string | undefined>>();

/** Test hook: clear the site-locale cache. */
export function _resetSiteLocaleCacheForTests(): void {
  _siteLocaleCache.clear();
}

/**
 * Probes Confluence's site-wide default language via
 * `GET /wiki/rest/api/settings/systemInfo` and returns the language subtag
 * (e.g. `"de_DE"` → `"de"`). Cached per tenant URL for the process lifetime.
 *
 * Never throws: returns `undefined` on any failure (auth, network, missing
 * scope, malformed payload). The caller (`pickLocale`) falls back to `"en"`.
 */
export async function getSiteDefaultLocale(cfg: Config): Promise<string | undefined> {
  const key = cfg.url;
  const cached = _siteLocaleCache.get(key);
  if (cached !== undefined) return cached;

  const promise = (async () => {
    try {
      const data = (await confluenceJson(`${requireV1(cfg, "badgeLocale.site")}/settings/systemInfo`)) as {
        defaultLocale?: unknown;
      };
      const raw = typeof data?.defaultLocale === "string" ? data.defaultLocale : undefined;
      if (!raw) return undefined;
      // Confluence returns "en_GB"/"de_DE"; normalize to "en"/"de".
      return raw.split(/[_-]/)[0].toLowerCase() || undefined;
    } catch {
      return undefined;
    }
  })();

  _siteLocaleCache.set(key, promise);
  return promise;
}

// --- Content State (page status badge) ---

export async function getContentState(
  pageId: string,
  container?: ContainerOptions
): Promise<ContentStateData | null> {
  const cfg = await getConfig();
  const url = new URL(`${requireV1(cfg, "contentState")}/content/${pageId}/state`);
  url.searchParams.set("status", container?.draft ? "draft" : "current");
  try {
    const data = await confluenceJson(url.toString());
    // Confluence Cloud returns the state wrapped:
    //   { "contentState": { "id": …, "name": …, "color": … }, "lastUpdated": … }
    // When no state is set: { "contentState": null } (or an older shape with
    // just name/color at the top level on some DC variants).
    const state =
      data && typeof data === "object" && "contentState" in data
        ? (data as { contentState: unknown }).contentState
        : data;
    if (!state || typeof state !== "object") return null;
    const s = state as { name?: unknown; color?: unknown };
    if (typeof s.name !== "string" || typeof s.color !== "string") return null;
    return ContentStateSchema.parse({ name: s.name, color: s.color });
  } catch (err) {
    if (err instanceof ConfluenceApiError && err.status === 404) return null;
    throw err;
  }
}

export async function setContentState(
  pageId: string,
  name: string,
  color: string,
  attempt = 0,
  container?: ContainerOptions
): Promise<void> {
  const cfg = await getConfig();
  const url = new URL(`${requireV1(cfg, "contentState")}/content/${pageId}/state`);
  url.searchParams.set("status", container?.draft ? "draft" : "current");
  try {
    await guardPageSideWrite(pageId, () =>
      confluenceSend(url.toString(), {
        method: "PUT",
        body: JSON.stringify({ name, color }),
      })
    );
  } catch (err) {
    // R1 exemption: the only automatic retry of a PUT. Setting a status is
    // idempotent (same name and colour), so a repeat cannot double-apply.
    if (err instanceof ConfluenceApiError && err.status === 409 && attempt < 2) {
      await new Promise((resolve) => setTimeout(resolve, 200));
      return setContentState(pageId, name, color, attempt + 1, container);
    }
    throw err;
  }
}

export async function removeContentState(
  pageId: string,
  container?: ContainerOptions
): Promise<void> {
  const cfg = await getConfig();
  const url = new URL(`${requireV1(cfg, "contentState")}/content/${pageId}/state`);
  url.searchParams.set("status", container?.draft ? "draft" : "current");
  try {
    await guardPageSideWrite(pageId, () => confluenceSend(url.toString(), { method: "DELETE" }));
  } catch (err) {
    // Idempotent — removing a status that doesn't exist is not an error
    if (err instanceof ConfluenceApiError && (err.status === 404 || err.status === 409)) return;
    throw err;
  }
}

function segmentFor(type: ContentType): ContentSegment {
  return type === "blogpost" ? "blogposts" : "pages";
}

export async function getFooterComments(
  pageId: string,
  limit = 250,
  type: ContentType = "page"
): Promise<CommentData[]> {
  const raw = await v2Get(`/${segmentFor(type)}/${pageId}/footer-comments`, {
    "body-format": "storage",
    limit,
  });
  return CommentsResultSchema.parse(raw).results;
}

export async function getInlineComments(
  pageId: string,
  resolutionStatus: "open" | "resolved" | "all",
  limit = 250,
  type: ContentType = "page"
): Promise<CommentData[]> {
  const params: Record<string, string | number> = {
    "body-format": "storage",
    limit,
  };
  if (resolutionStatus !== "all") {
    params["resolution-status"] = resolutionStatus;
  }
  const raw = await v2Get(`/${segmentFor(type)}/${pageId}/inline-comments`, params);
  return CommentsResultSchema.parse(raw).results;
}

export async function getCommentReplies(
  commentId: string,
  type: "footer" | "inline"
): Promise<CommentData[]> {
  const path =
    type === "footer"
      ? `/footer-comments/${commentId}/children`
      : `/inline-comments/${commentId}/children`;
  const raw = await v2Get(path, { "body-format": "storage", limit: 250 });
  return CommentsResultSchema.parse(raw).results;
}

/**
 * A reply is keyed by its parent comment, whatever the container. A new
 * top-level comment names its container: `pageId` for a page, `blogPostId`
 * for a blog post (`type`, resolved by the caller).
 */
export async function createFooterComment(
  pageId: string,
  body: string,
  parentCommentId?: string,
  type: ContentType = "page"
): Promise<CommentData> {
  const cfg = await getConfig();
  const sanitized = sanitizeCommentBody(toStorageFormat(body));
  const label = cfg.attribution ? _clientLabel : undefined;
  const attributed = label
    ? `<p><em>[AI-generated by ${escapeXmlText(label)} via Epimethian]</em></p>${sanitized}`
    : `<p><em>[AI-generated via Epimethian]</em></p>${sanitized}`;

  const payload: Record<string, unknown> = parentCommentId
    ? {
        parentCommentId,
        body: { representation: "storage", value: attributed },
      }
    : {
        [type === "blogpost" ? "blogPostId" : "pageId"]: pageId,
        body: { representation: "storage", value: attributed },
      };

  const url = `${cfg.apiV2}/footer-comments`;
  return guardPageSideWrite(pageId, async () =>
    parseWriteResponse(CommentSchema, await v2Post("/footer-comments", payload), "POST", url)
  );
}

export async function createInlineComment(
  pageId: string,
  body: string,
  textSelection: string,
  textSelectionMatchIndex = 0,
  parentCommentId?: string
): Promise<CommentData> {
  const cfg = await getConfig();
  const sanitized = sanitizeCommentBody(toStorageFormat(body));
  const label = cfg.attribution ? _clientLabel : undefined;
  const attributed = label
    ? `<p><em>[AI-generated by ${escapeXmlText(label)} via Epimethian]</em></p>${sanitized}`
    : `<p><em>[AI-generated via Epimethian]</em></p>${sanitized}`;

  const inlineUrl = `${cfg.apiV2}/inline-comments`;

  if (parentCommentId) {
    return guardPageSideWrite(pageId, async () =>
      parseWriteResponse(
        CommentSchema,
        await v2Post("/inline-comments", {
          parentCommentId,
          body: { representation: "storage", value: attributed },
        }),
        "POST",
        inlineUrl
      )
    );
  }

  const page = await getPage(pageId, true);
  const pageBody = page.body?.storage?.value ?? page.body?.value ?? "";

  let count = 0;
  let idx = pageBody.indexOf(textSelection);
  while (idx !== -1) {
    count++;
    idx = pageBody.indexOf(textSelection, idx + 1);
  }

  if (count === 0) {
    throw new Error(
      `Text selection "${textSelection}" not found in page body. ` +
        `Verify the exact text to highlight (case-sensitive, whitespace-sensitive).`
    );
  }
  if (textSelectionMatchIndex >= count) {
    throw new Error(
      `textSelectionMatchIndex ${textSelectionMatchIndex} is out of range — ` +
        `found ${count} occurrence(s) of the selected text. Use index 0–${count - 1}.`
    );
  }

  return guardPageSideWrite(pageId, async () =>
    parseWriteResponse(
      CommentSchema,
      await v2Post("/inline-comments", {
        pageId,
        body: { representation: "storage", value: attributed },
        inlineCommentProperties: {
          textSelection,
          textSelectionMatchCount: count,
          textSelectionMatchIndex,
        },
      }),
      "POST",
      inlineUrl
    )
  );
}

export async function resolveComment(
  commentId: string,
  resolved: boolean,
  attempt = 0
): Promise<CommentData> {
  const raw = await v2Get(`/inline-comments/${commentId}`, {
    "body-format": "storage",
  });
  const comment = CommentSchema.parse(raw);

  if (comment.resolutionStatus === "dangling") {
    throw new Error(
      `Comment ${commentId} is dangling — its highlighted text has been edited away. ` +
        `Dangling comments cannot be resolved or reopened.`
    );
  }

  const currentVersion = comment.version?.number ?? 1;

  const putPayload: Record<string, unknown> = {
    version: { number: currentVersion + 1 },
    resolved,
  };

  let result: unknown;
  try {
    result = await v2Put(`/inline-comments/${commentId}`, putPayload);
  } catch (err) {
    // R1 exemption: retried on 409 only, and each retry re-reads the comment
    // version first; setting `resolved` is idempotent.
    if (err instanceof ConfluenceApiError && err.status === 409 && attempt < 2) {
      return resolveComment(commentId, resolved, attempt + 1);
    }
    throw err;
  }

  return CommentSchema.parse(result);
}

/** Parent hops followed when a reply carries no container id of its own. */
const MAX_COMMENT_PARENT_HOPS = 10;

/**
 * The id of the page or blog post a comment belongs to, for the space
 * allowlist. A reply that carries no container id is resolved through its
 * parent comments. Returns undefined when no container is found (a comment on
 * an attachment or custom content, or a chain longer than the hop limit); the
 * caller then fails closed.
 */
export async function getCommentContainerId(
  commentId: string,
  type: "footer" | "inline"
): Promise<string | undefined> {
  let id = commentId;
  for (let hop = 0; hop <= MAX_COMMENT_PARENT_HOPS; hop++) {
    const comment = CommentSchema.parse(await v2Get(`/${type}-comments/${id}`));
    const container = comment.pageId ?? comment.blogPostId;
    if (container) return container;
    if (!comment.parentCommentId) return undefined;
    id = comment.parentCommentId;
  }
  return undefined;
}

export async function deleteFooterComment(commentId: string): Promise<void> {
  await v2Delete(`/footer-comments/${commentId}`);
}

export async function deleteInlineComment(commentId: string): Promise<void> {
  await v2Delete(`/inline-comments/${commentId}`);
}

// --- Formatting helpers ---

const DANGEROUS_TAG_RE =
  /<(ac:structured-macro|script|iframe|embed|object)[\s\S]*?<\/\1>|<(ac:structured-macro|script|iframe|embed|object)[^>]*\/>/gi;

export function sanitizeCommentBody(body: string): string {
  // Strip to a fixed point: a single pass can reassemble a tag split around
  // an inner one, e.g. "<scr<script></script>ipt>…</script>".
  let stripped = body;
  let previous: string;
  do {
    previous = stripped;
    stripped = stripped.replace(DANGEROUS_TAG_RE, "");
  } while (stripped !== previous);
  if (stripped !== body) {
    console.error(
      "epimethian-mcp: sanitizeCommentBody stripped dangerous tags from comment body"
    );
  }
  return stripped;
}

const HTML_TAG_RE = /<\/?[a-z][a-z0-9]*(?::[a-z][a-z0-9-]*)?[\s>\/]/i;
const HTML_ENTITY_RE = /&(?:[a-zA-Z]+|#x?[0-9a-fA-F]+);/;

export function toStorageFormat(body: string): string {
  if (HTML_TAG_RE.test(body) || HTML_ENTITY_RE.test(body)) return body;
  return `<p>${body}</p>`;
}

/** Decode HTML entities in a string (no external dep). */
function decodeHtmlEntities(s: string): string {
  const named: Record<string, string> = {
    // XML basics
    amp: "&", lt: "<", gt: ">", quot: '"', apos: "'",
    // Whitespace
    nbsp: " ",
    // German
    uuml: "ü", auml: "ä", ouml: "ö", szlig: "ß",
    Uuml: "Ü", Auml: "Ä", Ouml: "Ö",
    // French
    eacute: "é", egrave: "è", agrave: "à", ecirc: "ê",
    ccedil: "ç", ocirc: "ô", icirc: "î", ucirc: "û",
    // Common typographic
    mdash: "—", ndash: "–", laquo: "«", raquo: "»",
    hellip: "…", ldquo: "“", rdquo: "”",
    lsquo: "‘", rsquo: "’",
    // Currency / misc
    euro: "€", copy: "©", reg: "®", trade: "™",
  };
  return s.replace(/&(#x[0-9a-fA-F]+|#[0-9]+|[a-zA-Z]+);/g, (_full, ref: string) => {
    if (ref.startsWith("#x") || ref.startsWith("#X")) {
      return String.fromCodePoint(parseInt(ref.slice(2), 16));
    }
    if (ref.startsWith("#")) {
      return String.fromCodePoint(parseInt(ref.slice(1), 10));
    }
    return named[ref] ?? _full;
  });
}

/** Numeric-prefix pattern, e.g. "1." or "1.2." or "1.2.3." with optional trailing space. */
const OUTLINE_PREFIX_RE = /^\d+(?:\.\d+)*\.\s*/;

/**
 * Extract headings from Confluence storage format HTML.
 * Returns a numbered outline string, e.g.:
 *   1. Introduction
 *   1.1. Background
 *   1.2. Lesereihenfolge        ← stored as "1.2. Lesereihenfolge"; prefix not doubled
 *   2. Architecture
 */
export function extractHeadings(storageHtml: string): string {
  const headingRe = /<h([1-6])[^>]*>(.*?)<\/h\1>/gi;
  const counters = [0, 0, 0, 0, 0, 0]; // h1–h6
  const lines: string[] = [];
  let match;

  while ((match = headingRe.exec(storageHtml)) !== null) {
    const level = parseInt(match[1], 10);
    // Reset all deeper counters
    for (let i = level; i < 6; i++) counters[i] = 0;
    counters[level - 1]++;
    const syntheticNumber = counters.slice(0, level).filter(n => n > 0).join(".");
    // Strip HTML tags, then decode entities
    const raw = decodeHtmlEntities(match[2].replace(/<[^>]+>/g, "").trim());
    // If the stored text already begins with the same numeric prefix we would
    // generate (e.g. "1.2. Lesereihenfolge" vs synthetic "1.2."), use the
    // raw text as-is to avoid duplication ("1.2. 1.2. Lesereihenfolge").
    // OUTLINE_PREFIX_RE matches "1.2." with optional trailing space;
    // syntheticNumber is "1.2" (no dot), so we compare against syntheticNumber+".".
    const headingPrefixMatch = raw.match(OUTLINE_PREFIX_RE);
    const syntheticPrefix = syntheticNumber + ". ";
    const text =
      headingPrefixMatch !== null &&
      headingPrefixMatch[0].trimEnd() === syntheticNumber + "."
        ? raw                    // already has this number — use as-is
        : `${syntheticPrefix}${raw}`;
    lines.push(`${"  ".repeat(level - 1)}${text}`);
  }

  return lines.length > 0 ? lines.join("\n") : "(no headings found)";
}

/**
 * Replace every `<![CDATA[...]]>` block in storage with a same-length run of
 * spaces so node-html-parser can parse the surrounding structure without
 * being derailed by the CDATA payload.
 *
 * Why: node-html-parser has no notion of CDATA. When it encounters `<![CDATA[`
 * it just keeps reading as HTML, so content like `` `<resource>.<access_mode>` ``
 * inside a `<ac:plain-text-body><![CDATA[...]]></ac:plain-text-body>` gets
 * parsed as nested `<resource>`/`<access_mode>` tags, the inner text is lost,
 * and the enclosing `</ac:plain-text-body>` and `</ac:structured-macro>` close
 * tags get attached to the wrong subtree — so sibling scans don't find the
 * next heading, `toString()` re-serialisation drops the CDATA, and an
 * `innerHTML = ...` round-trip destroys the code macro.
 *
 * Masking with same-length whitespace preserves every byte offset in the
 * string, so we can parse the masked copy to discover structure, then slice
 * the ORIGINAL string by the reported `.range` offsets to preserve CDATA
 * byte-for-byte. This affects only read-side DOM traversal; the output is
 * always built from the unmasked source.
 */
function maskCdataForParse(storage: string): string {
  return storage.replace(/<!\[CDATA\[[\s\S]*?\]\]>/g, (m) => " ".repeat(m.length));
}

/**
 * Find a heading element anywhere in the DOM tree (including inside
 * ac:layout cells) whose text matches the target. Returns the heading
 * element and its sibling list within the parent container, or null.
 *
 * Matching strategy (strict → tolerant):
 *  1. Exact case-insensitive match on decoded heading text.
 *  2. If zero exact matches, retry stripping a leading numeric outline
 *     prefix (e.g. "1.2. ") from BOTH the stored heading text and the
 *     search term before comparing.  This lets a caller supply either
 *     "Lesereihenfolge" or "1.2. Lesereihenfolge" and resolve the same
 *     heading regardless of how it is stored.
 *  3. Ambiguity guard: if the stripped fallback yields >1 hit, prefer
 *     whichever also has an exact-text match; if still >1, throw rather
 *     than silently picking the wrong one.
 */
function findHeadingInTree(
  root: import("node-html-parser").HTMLElement,
  headingText: string
): { siblings: import("node-html-parser").Node[]; startIdx: number; headingLevel: number } | null {
  type HTMLElement = import("node-html-parser").HTMLElement;

  /** Build the return value for a matched heading element, or null if the
   *  heading has no valid parent-child relationship. */
  function resultFor(heading: HTMLElement): { siblings: import("node-html-parser").Node[]; startIdx: number; headingLevel: number } | null {
    const tagMatch = heading.tagName.match(/^H([1-6])$/i);
    if (!tagMatch) return null;
    const parent = heading.parentNode as HTMLElement;
    const siblings = parent.childNodes;
    const startIdx = siblings.indexOf(heading);
    if (startIdx === -1) return null;
    return { siblings, startIdx, headingLevel: parseInt(tagMatch[1], 10) };
  }

  // Depth-first search for all heading elements
  const allHeadings = root.querySelectorAll("h1, h2, h3, h4, h5, h6") as HTMLElement[];

  // Pass 1 — exact (case-insensitive, entity-decoded) match
  const needle = headingText.toLowerCase();
  const exactMatches: HTMLElement[] = [];
  for (const heading of allHeadings) {
    const storedText = decodeHtmlEntities(heading.text.trim()).toLowerCase();
    if (storedText === needle) exactMatches.push(heading);
  }
  if (exactMatches.length > 0) {
    // Use first exact match (exact equality means no ambiguity risk)
    for (const h of exactMatches) {
      const r = resultFor(h);
      if (r) return r;
    }
  }

  // Pass 2 — tolerant stripped match (only when exact yielded zero hits)
  const strippedNeedle = needle.replace(OUTLINE_PREFIX_RE, "");
  const strippedMatches: HTMLElement[] = [];
  for (const heading of allHeadings) {
    const storedText = decodeHtmlEntities(heading.text.trim()).toLowerCase();
    const strippedStored = storedText.replace(OUTLINE_PREFIX_RE, "");
    if (strippedStored === strippedNeedle) strippedMatches.push(heading);
  }

  if (strippedMatches.length === 0) return null;

  if (strippedMatches.length === 1) {
    return resultFor(strippedMatches[0]);
  }

  // More than one stripped match — check if exactly one also has an exact
  // text match (different from the needle, but matching each other, e.g.
  // caller supplied bare "Notes" and two headings both strip to "notes"
  // but one was stored as "1.2. Notes" and the other as "2.1. Notes").
  // In that ambiguous case we cannot pick safely → throw.
  // Heading text is tenant-authored and this message reaches the agent
  // unfenced, so each heading is sanitised, fence-escaped, length-capped and
  // JSON-quoted (control characters and newlines cannot forge extra lines).
  const quoteTenant = (s: string): string =>
    JSON.stringify(escapeFenceContent(sanitiseTenantText(s)).slice(0, 120));
  const strippedTexts = strippedMatches
    .map(h => quoteTenant(decodeHtmlEntities(h.text.trim())))
    .join(", ");
  // The caller's `headingText` is often copied from a previous read, so it is
  // treated the same way (single-quoted; JSON escaping applied inside).
  throw new Error(
    `Section '${quoteTenant(headingText).slice(1, -1)}' is ambiguous; matched ${strippedMatches.length} headings: ${strippedTexts}`
  );
}

/**
 * Compute the byte range of the section under a heading in `storageHtml`.
 *
 * Returns `[sectionStart, sectionEnd)` where:
 *   - sectionStart = heading element's start offset
 *   - sectionEnd   = start of the next equal-or-higher-level heading among
 *                    the heading's direct siblings, or the end of the last
 *                    sibling in that list when no such heading exists.
 *
 * Works correctly in the presence of CDATA blocks via `maskCdataForParse`.
 */
function findSectionRange(
  storageHtml: string,
  headingText: string,
): { headingStart: number; headingEnd: number; sectionEnd: number } | null {
  const { parse } = require("node-html-parser") as typeof import("node-html-parser");
  // Parse a CDATA-masked copy so the DOM structure reflects the real
  // page layout; use the ORIGINAL string for the returned offsets.
  const root = parse(maskCdataForParse(storageHtml));

  const found = findHeadingInTree(root, headingText);
  if (!found) return null;

  const { siblings, startIdx, headingLevel } = found;
  const heading = siblings[startIdx] as import("node-html-parser").HTMLElement;

  let sectionEnd: number | undefined;
  for (let i = startIdx + 1; i < siblings.length; i++) {
    const node = siblings[i];
    if (node.nodeType !== 1) continue;
    const el = node as import("node-html-parser").HTMLElement;
    const tagMatch = el.tagName?.match(/^H([1-6])$/i);
    if (tagMatch && parseInt(tagMatch[1], 10) <= headingLevel) {
      sectionEnd = el.range[0];
      break;
    }
  }
  if (sectionEnd === undefined) {
    sectionEnd =
      startIdx + 1 < siblings.length
        ? siblings[siblings.length - 1].range[1]
        : heading.range[1];
  }

  return {
    headingStart: heading.range[0],
    headingEnd: heading.range[1],
    sectionEnd,
  };
}

/**
 * Extract the content under a specific heading from storage format HTML.
 * Returns the heading element + all sibling content until the next heading
 * of equal or higher level. Returns null if the heading is not found.
 *
 * Searches the entire DOM tree, including inside ac:layout cells. CDATA
 * sections in the source are preserved byte-for-byte (see maskCdataForParse).
 */
export function extractSection(storageHtml: string, headingText: string): string | null {
  const r = findSectionRange(storageHtml, headingText);
  if (r === null) return null;
  return storageHtml.slice(r.headingStart, r.sectionEnd);
}

/**
 * Extract only the body content under a heading (excluding the heading itself).
 * Used by update_page_section to feed the current section body to the
 * token-aware write path so that <ac:emoticon> and other Confluence elements
 * within the section are preserved when the caller submits markdown.
 *
 * CDATA sections are preserved byte-for-byte (see maskCdataForParse).
 */
export function extractSectionBody(storageHtml: string, headingText: string): string | null {
  const r = findSectionRange(storageHtml, headingText);
  if (r === null) return null;
  return storageHtml.slice(r.headingEnd, r.sectionEnd);
}

/**
 * Replace the content under a specific heading in storage format HTML.
 * The heading itself is preserved; content between it and the next heading
 * of equal or higher level is replaced with newContent.
 * Returns the full HTML with the section replaced, or null if heading not found.
 *
 * Searches the entire DOM tree, including inside ac:layout cells. The splice
 * is performed at byte offsets on the ORIGINAL storage string — the DOM is
 * used only to locate section bounds — so CDATA sections in the preserved
 * regions, and any CDATA the caller supplies in newContent, survive intact.
 */
export function replaceSection(
  storageHtml: string,
  headingText: string,
  newContent: string
): string | null {
  const r = findSectionRange(storageHtml, headingText);
  if (r === null) return null;
  return (
    storageHtml.slice(0, r.headingEnd) +
    newContent +
    storageHtml.slice(r.sectionEnd)
  );
}

/**
 * Truncate storage format HTML at the nearest element boundary.
 * Appends a truncation marker showing how much was cut.
 */
export function truncateStorageFormat(storageHtml: string, maxLength: number): string {
  if (storageHtml.length <= maxLength) return storageHtml;

  // Find the last complete element boundary (closing tag) before maxLength
  let cutoff = maxLength;
  // Look backward for the end of a complete tag
  const closingTagRe = /<\/[a-z][a-z0-9]*>/gi;
  let lastClose = 0;
  let match;
  while ((match = closingTagRe.exec(storageHtml)) !== null) {
    const tagEnd = match.index + match[0].length;
    if (tagEnd <= maxLength) {
      lastClose = tagEnd;
    } else {
      break;
    }
  }

  // Use the last complete element boundary, or maxLength if no tags found
  cutoff = lastClose > 0 ? lastClose : maxLength;
  const truncated = storageHtml.slice(0, cutoff);
  return `${truncated}\n\n[truncated at ${cutoff} of ${storageHtml.length} characters]`;
}

/** Parameters that are safe to show in macro placeholders. */
const SAFE_MACRO_PARAMS = new Set([
  "language", "title", "linenumbers", "theme", "collapse",
  "appearance", "color", "type", "name", "width", "height",
]);

/**
 * Macros whose body is ordinary rich text. The markdown view renders these as
 * labelled block quotes so an edit inside a panel or expand is visible to a
 * diff; every other macro stays a one-line placeholder.
 */
const RICH_TEXT_MACROS: ReadonlySet<string> = new Set([
  "info", "note", "warning", "tip", "panel", "expand",
]);

/**
 * Nesting depth at which rich-text macros stop being expanded and fall back
 * to a placeholder. Real pages nest two or three deep; the cap keeps parse
 * work linear on adversarial input.
 */
const MAX_MACRO_NESTING = 20;

/** Counts Confluence elements the view could not show (drives the footer). */
interface ViewState {
  hiddenElements: number;
}

type DomElement = import("node-html-parser").HTMLElement;
type DomNode = import("node-html-parser").Node;

function isElement(node: DomNode): node is DomElement {
  return node.nodeType === 1;
}

function isTag(el: DomElement, tag: string): boolean {
  return el.rawTagName?.toLowerCase() === tag;
}

/**
 * The outermost `ac:structured-macro` elements, in document order. Iterative:
 * a page with thousands of nested elements must not overflow the call stack.
 */
function outermostMacros(root: DomElement): DomElement[] {
  const found: DomElement[] = [];
  const stack: DomNode[] = [...root.childNodes].reverse();
  for (let node = stack.pop(); node !== undefined; node = stack.pop()) {
    if (!isElement(node)) continue;
    if (isTag(node, "ac:structured-macro")) {
      found.push(node);
      continue;
    }
    for (let i = node.childNodes.length - 1; i >= 0; i--) stack.push(node.childNodes[i]!);
  }
  return found;
}

/** `[macro: name (safe=params)]`, built from this macro's own parameters only. */
function macroLabel(el: DomElement): string {
  const name = el.getAttribute("ac:name") ?? "unknown";
  const params: string[] = [];
  for (const child of el.childNodes) {
    if (!isElement(child) || !isTag(child, "ac:parameter")) continue;
    // Only plain-text parameters; a parameter wrapping an element (a user
    // mention, say) has nothing safe to show.
    if (!child.childNodes.every((n) => n.nodeType === 3)) continue;
    const paramName = child.getAttribute("ac:name");
    if (paramName !== undefined && SAFE_MACRO_PARAMS.has(paramName)) {
      params.push(`${paramName}=${child.text}`);
    }
  }
  const paramStr = params.length > 0 ? ` (${params.join(", ")})` : "";
  // The label is embedded in HTML that turndown parses, so escape it.
  return `[macro: ${escapeXmlText(name)}${escapeXmlText(paramStr)}]`;
}

/** The inner storage of a macro's `ac:rich-text-body`, or undefined when it has none. */
function richTextBodyOf(el: DomElement, storage: string): string | undefined {
  const body = el.childNodes.find(
    (n): n is DomElement => isElement(n) && isTag(n, "ac:rich-text-body"),
  );
  if (!body) return undefined;
  // Slice the ORIGINAL storage (the parse ran on a CDATA-masked copy of the
  // same length) and strip the wrapper tags.
  const m = storage
    .slice(body.range[0], body.range[1])
    .match(/^<ac:rich-text-body\b[^>]*>([\s\S]*)<\/ac:rich-text-body\s*>$/i);
  return m ? m[1] : "";
}

function renderMacro(el: DomElement, storage: string, state: ViewState, depth: number): string {
  const label = macroLabel(el);
  const name = (el.getAttribute("ac:name") ?? "").toLowerCase();
  if (RICH_TEXT_MACROS.has(name) && depth < MAX_MACRO_NESTING) {
    const inner = richTextBodyOf(el, storage);
    if (inner !== undefined) {
      return `\n\n<blockquote><p>${label}</p>${prepareForMarkdown(inner, state, depth + 1)}</blockquote>\n\n`;
    }
  }
  state.hiddenElements++;
  return `\n\n${label}\n\n`;
}

/** Replace every outermost macro in `storage`; nested rich-text macros recurse. */
function replaceStructuredMacros(storage: string, state: ViewState, depth: number): string {
  if (!/<ac:structured-macro/i.test(storage)) return storage;
  const { parse } = require("node-html-parser") as typeof import("node-html-parser");
  // Parse a CDATA-masked copy (same length) so code bodies cannot derail the
  // structure; slice the original by the reported offsets.
  const macros = outermostMacros(parse(maskCdataForParse(storage)));
  let out = "";
  let last = 0;
  for (const el of macros) {
    out += storage.slice(last, el.range[0]) + renderMacro(el, storage, state, depth);
    last = el.range[1];
  }
  return out + storage.slice(last);
}

/** Everything `toMarkdownView` does before turndown, applied at one nesting level. */
function prepareForMarkdown(storage: string, state: ViewState, depth: number): string {
  let processed = replaceStructuredMacros(storage, state, depth);

  // Replace <ac:layout> blocks with column count placeholders
  processed = processed.replace(
    /<ac:layout>[\s\S]*?<\/ac:layout>/gi,
    (match) => {
      state.hiddenElements++;
      const cellCount = (match.match(/<ac:layout-cell/gi) || []).length;
      return `\n\n[layout: ${cellCount}-column]\n\n`;
    }
  );

  // Replace <ac:image> and <ri:attachment> references
  processed = processed.replace(
    /<ac:image[^>]*>[\s\S]*?<\/ac:image>/gi,
    (match) => {
      state.hiddenElements++;
      const filenameMatch = match.match(/ri:filename="([^"]*)"/);
      const name = filenameMatch ? filenameMatch[1] : "unknown";
      return `[image: ${name}]`;
    }
  );

  // Replace standalone <ri:attachment> refs outside of ac:image
  processed = processed.replace(
    /<ri:attachment ri:filename="([^"]*)"[^>]*\/>/gi,
    (_match, filename) => {
      state.hiddenElements++;
      return `[attachment: ${filename}]`;
    }
  );

  // Replace <ac:emoticon> with placeholder
  processed = processed.replace(
    /<ac:emoticon[^>]*ac:name="([^"]*)"[^>]*\/>/gi,
    (_match, name) => {
      state.hiddenElements++;
      return `[emoticon: ${name}]`;
    }
  );

  return processed;
}

/**
 * Convert Confluence storage format HTML to a read-only markdown rendering.
 * Confluence-specific elements (macros, layouts, images) are replaced with
 * human-readable placeholders, except that the rich-text bodies of
 * info/note/warning/tip/panel/expand are rendered as labelled block quotes.
 * This is a one-way, lossy conversion — the output must never be written
 * back to Confluence.
 */
export function toMarkdownView(storageHtml: string): string {
  const state: ViewState = { hiddenElements: 0 };
  const processed = prepareForMarkdown(storageHtml, state, 0);

  // Convert remaining HTML to markdown
  const turndown = new TurndownService({
    headingStyle: "atx",
    codeBlockStyle: "fenced",
  });
  let markdown = turndown.turndown(processed);

  // Unescape brackets in our placeholders that turndown escaped
  markdown = markdown.replace(/\\\[([^\]]*)\\\]/g, "[$1]");

  // Append element count footer
  if (state.hiddenElements > 0) {
    markdown += `\n\n---\n[Page contains ${state.hiddenElements} Confluence element${state.hiddenElements === 1 ? "" : "s"} not shown in this view. Use format: storage to see full content.]`;
  }

  return markdown;
}

/**
 * Detect if a body string is likely markdown rather than Confluence storage
 * format (storage XHTML).
 *
 * Decision logic:
 *  1. Strong storage signals → return false immediately (body is storage).
 *     - Any `<ac:` or `<ri:` tag: these are Confluence-only storage elements
 *       and never appear in markdown bodies.
 *  2. Strong markdown signals → return true if at least one matches.
 *     - GFM table separator line (`| --- |`)
 *     - Fenced code block (``` at line start)
 *     - ATX heading (`# Heading`)
 *     - GitHub alert (`> [!NOTE]`)
 *     - Pandoc container fence (`::: panel`)
 *     - Setext heading underline (`---` or `===` alone on a line)
 *     - Unordered list marker (`- ` or `* ` at line start)
 *     - Ordered list marker (`1. ` at line start)
 *     - Numbered reference (`[1]:` at line start)
 *  3. Weak/neutral signals are ignored in isolation — a markdown body may
 *     legitimately contain `<br/>`, `<hr/>`, `<details>`, etc.
 *  4. Fallback: no strong storage signal AND no strong markdown signal → treat
 *     as storage (conservative, matches prior behaviour).
 */
export function looksLikeMarkdown(body: string): boolean {
  // Strip fenced code blocks before checking for storage signals.
  // Markdown documenting Confluence may contain <ac:*> inside code
  // fences — those should NOT trigger the storage-format path.
  const withoutCodeBlocks = body.replace(/^(`{3,})[^\n]*\n[\s\S]*?^\1\s*$/gm, "");

  // 1. Strong storage signals: Confluence-specific XML namespaces
  //    (checked OUTSIDE code blocks only).
  if (/<ac:/i.test(withoutCodeBlocks) || /<ri:/i.test(withoutCodeBlocks)) {
    return false;
  }

  // 2. Strong markdown signals.
  //
  // All line-anchored; Track A5 tightened this set by removing the inline
  // patterns `/\*\*…\*\*/` (inline bold) and `/\[…\]\(…\)/` (inline link).
  // Those inline signals were too forgiving — pure Confluence storage XHTML
  // containing `<a href="...">example</a>` was classified as markdown and
  // re-converted, corrupting legitimate content. See
  // `doc/design/investigations/investigate-agent-loop-and-mass-damage/08-format-misdetection.md`
  // for the analysis.
  //
  // Trade-off: a caller who submits plain prose like "this is **bold** text"
  // with NO structural markdown signals now gets storage-format interpretation
  // and a literal `**bold**` rendered in Confluence. Callers who want inline
  // markdown must include at least one line-anchored structural signal
  // (a heading, a list, a code fence, etc.) for the body to be detected as
  // markdown.
  const STRONG_MARKDOWN_SIGNALS: RegExp[] = [
    /^\|[\s\-:|]+\|\s*$/m,           // GFM table separator
    /^```/m,                           // fenced code block
    /^#{1,6}\s+/m,                     // ATX heading
    /^>\s*\[!(INFO|NOTE|TIP|WARNING|CAUTION|IMPORTANT)\]/im, // GitHub alert
    /^:::[ \t]/m,                      // Pandoc container fence
    /^[-=]{2,}\s*$/m,                  // setext heading underline
    /^[-*]\s+/m,                       // unordered list
    /^\d+\.\s+/m,                      // ordered list
    /^\[\d+\]:/m,                      // numbered reference
  ];

  if (STRONG_MARKDOWN_SIGNALS.some((re) => re.test(body))) {
    return true;
  }

  // 3. No strong signals either way. If body starts with an HTML/XML tag,
  //    it's more likely storage format. Otherwise, treat as markdown —
  //    plain paragraph text is valid markdown and should be converted.
  const trimmed = body.trimStart();
  return !/^<[a-zA-Z]/i.test(trimmed);
}

export type FormatPageOptions = {
  includeBody?: boolean;
  headingsOnly?: boolean;
};

export async function formatPage(page: PageData, includeBody: boolean): Promise<string>;
export async function formatPage(page: PageData, options: FormatPageOptions): Promise<string>;
export async function formatPage(
  page: PageData,
  optionsOrIncludeBody: boolean | FormatPageOptions
): Promise<string> {
  const options: FormatPageOptions =
    typeof optionsOrIncludeBody === "boolean"
      ? { includeBody: optionsOrIncludeBody }
      : optionsOrIncludeBody;

  const { includeBody = false, headingsOnly = false } = options;

  const cfg = await getConfig();
  const spaceKey = page.spaceId ?? page.space?.key ?? "N/A";
  const version = page.version?.number ?? 0;
  const webui = page._links?.webui ?? "";
  // Gateway mode: a response's `_links.base` may name the gateway; build from the site URL.
  const base = (cfg.apiMode === "gateway" ? undefined : page._links?.base) ?? `${cfg.url}/wiki`;
  const url = webui
    ? `${base}${webui}`
    : `${cfg.url}/wiki/pages/${page.id}`;

  // Titles are tenant-authored free text; wrap them in a per-title fence.
  // Spec §4c (untrusted-content-fence-spec.md).
  const titleFenced = fenceUntrusted(page.title, {
    pageId: page.id,
    field: "title",
  });

  const lines = [
    "Title:",
    titleFenced,
    `ID: ${page.id}`,
    ...(page.contentType === "blogpost" ? ["Type: blog post"] : []),
    `Space: ${spaceKey}`,
    `Version: ${version}`,
    `URL: ${url}`,
  ];

  if (headingsOnly) {
    const body = page.body?.storage?.value ?? page.body?.value ?? "";
    const outline = extractHeadings(body);
    lines.push(
      "",
      "Headings:",
      fenceUntrusted(outline, { pageId: page.id, field: "headings" })
    );
  } else if (includeBody) {
    const body = page.body?.storage?.value ?? page.body?.value ?? "";
    if (body) {
      lines.push(
        "",
        "Content:",
        fenceUntrusted(body, { pageId: page.id, field: "body" })
      );
    }
  }

  return lines.join("\n");
}
