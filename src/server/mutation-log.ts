/**
 * Write-ahead mutation log for forensics and recovery.
 *
 * Appends a JSON record to a local JSONL file for every write operation.
 * Survives process crashes. Enables forensics and automated rollback.
 *
 * Security hardening (per design review):
 * - Directory created with mode 0o700 (owner-only)
 * - Files written with mode 0o600 (owner-only read/write)
 * - Symlink checks on the log directory (Finding 4)
 * - Page titles NOT logged to avoid cross-tenant metadata leakage (Finding 5)
 * - Error messages sanitized to prevent body content leakage (Finding 5)
 * - Startup sweep deletes log files older than 30 days (Finding 12)
 */

import {
  appendFileSync,
  mkdirSync,
  existsSync,
  lstatSync,
  readdirSync,
  statSync,
  unlinkSync,
  openSync,
  writeSync,
  closeSync,
  constants as fsConstants,
} from "node:fs";
import { join } from "node:path";
import { createHash } from "node:crypto";

// `O_NOFOLLOW` is POSIX-only; fall back to 0 on Windows. (E2: added so the
// initial create refuses to follow an attacker-planted symlink at logPath,
// complementing the existing `O_EXCL` / `"ax"` protection.)
const O_NOFOLLOW: number = fsConstants.O_NOFOLLOW ?? 0;

export interface MutationRecord {
  timestamp: string;
  operation:
    | "create_page"
    | "update_page"
    | "update_page_section"
    | "delete_page"
    | "delete_blog_post"
    | "archive_and_delete"
    | "delete_pages"
    | "prepend_to_page"
    | "append_to_page"
    | "revert_page"
    | "add_drawio_diagram"
    | "update_drawio_diagram"
    | "update_attachment"
    | "create_blog_post"
    | "update_blog_post";
  /** Content id: a page id, or a blog post id for the blog post operations. */
  pageId: string;
  oldVersion?: number;
  newVersion?: number;
  oldBodyLen?: number;
  newBodyLen?: number;
  /** SHA-256 hash of the old body (for integrity verification without storing content). */
  oldBodyHash?: string;
  /** SHA-256 hash of the new body (for integrity verification without storing content). */
  newBodyHash?: string;
  /** MCP client label (e.g. "Claude Code", "Cursor") — identifies which agent made the change. */
  clientLabel?: string;
  replaceBody?: boolean;
  confirmShrinkage?: boolean;
  confirmStructureLoss?: boolean;
  /**
   * Track E2: provenance of destructive flag values / page IDs.
   * See doc/design/investigations/investigate-prompt-injection-hardening/03-flag-provenance.md.
   */
  source?: "user_request" | "file_or_cli_input" | "chained_tool_output" | "elicitation_response" | "inferred_user_request";
  /**
   * Track D2: injection signals detected on reads that preceded this write.
   * Populated when fenceUntrusted's signal scanner fired on any tool response
   * the agent consumed in the last 60s before issuing this write.
   */
  precedingSignals?: string[];
  /**
   * Track C1: byte-equivalent deletion suppressions. Each entry records a
   * (deleted, created) token pair whose post-canonicalisation XML compared
   * equal — meaning the agent regenerated identical content with different
   * attribute ordering / whitespace. Emitted only when the
   * EPIMETHIAN_SUPPRESS_EQUIVALENT_DELETIONS feature flag is enabled and
   * at least one pair was suppressed; absent otherwise.
   *
   * This is the audit-log mitigation called out in the C1 plan: a buggy
   * canonicaliser would let genuinely lost content slip past the deletion
   * gate, so every suppression must be observable for postmortem.
   *
   * The fields carry NO content: only the pre-existing deletion-side token
   * ID, the freshly-emitted creation-side token ID, and the macro kind.
   */
  regeneratedTokens?: Array<{ oldId: string; newId: string; kind: string }>;
  /**
   * R1: set to "unknown" when the request was sent but no usable response
   * came back (timeout, network error), so the write may or may not have been
   * applied. A forensic audit must not read such a record as "not written".
   */
  outcome?: "unknown";
  error?: string;
  /**
   * Attachment uploads that replace an existing file (`update_attachment`,
   * and the upload step of `update_drawio_diagram`). The hash is the first
   * 16 hex chars of the SHA-256 of the uploaded bytes; no content is logged.
   */
  attachmentId?: string;
  oldAttachmentVersion?: number;
  newAttachmentVersion?: number;
  attachmentHash?: string;
}

const MAX_LOG_AGE_MS = 30 * 24 * 60 * 60 * 1000; // 30 days
const MAX_ERROR_LEN = 200;

/**
 * Compute a SHA-256 hash of a body string. Returns the first 16 hex chars
 * (64 bits) — enough for integrity verification without bloating logs.
 * Safe to log: no reverse mapping to content (Finding 5 compliant).
 */
export function bodyHash(body: string): string {
  return createHash("sha256").update(body).digest("hex").slice(0, 16);
}

let logPath: string | null = null;
let logFd: number | null = null;

/**
 * Sanitize an error message to prevent leaking page body content.
 * Truncates to MAX_ERROR_LEN and strips anything after a newline.
 */
function sanitizeErrorMessage(err: unknown): string {
  const msg = err instanceof Error ? err.message : String(err);
  const firstLine = msg.split("\n")[0]!;
  return firstLine.length > MAX_ERROR_LEN
    ? firstLine.slice(0, MAX_ERROR_LEN) + "..."
    : firstLine;
}

/**
 * Delete log files older than 30 days.
 */
function sweepOldLogs(dir: string): void {
  try {
    const now = Date.now();
    for (const name of readdirSync(dir)) {
      if (!name.startsWith("mutations-") || !name.endsWith(".jsonl")) continue;
      const filePath = join(dir, name);
      try {
        const stat = statSync(filePath);
        if (now - stat.mtimeMs > MAX_LOG_AGE_MS) {
          unlinkSync(filePath);
        }
      } catch {
        // Skip files we can't stat/delete
      }
    }
  } catch {
    // Non-critical — don't break startup for cleanup failures
  }
}

/**
 * Initialize the mutation log. Call once at server startup.
 * @param dir — directory for log files (e.g., ~/.epimethian/logs/)
 */
export function initMutationLog(dir: string): void {
  // Create directory with owner-only permissions
  if (!existsSync(dir)) {
    mkdirSync(dir, { recursive: true, mode: 0o700 });
  } else {
    // Verify the directory is not a symlink (Finding 4)
    const stat = lstatSync(dir);
    if (stat.isSymbolicLink()) {
      throw new Error(
        `Mutation log directory ${dir} is a symlink — refusing to write. ` +
          `Remove the symlink and restart.`,
      );
    }
  }

  // Sweep old log files on startup (Finding 12)
  sweepOldLogs(dir);

  // One log file per server process, named by start time
  const ts = new Date().toISOString().replace(/[:.]/g, "-");
  logPath = join(dir, `mutations-${ts}.jsonl`);

  // Open with exclusive create + append + owner-only perms (Finding 4) and
  // O_NOFOLLOW (E2) — the numeric flag form is required because the string
  // mode "ax" does not compose with extra flags.
  const CREATE_FLAGS =
    fsConstants.O_WRONLY |
    fsConstants.O_APPEND |
    fsConstants.O_CREAT |
    fsConstants.O_EXCL |
    O_NOFOLLOW;
  const FALLBACK_FLAGS =
    fsConstants.O_WRONLY |
    fsConstants.O_APPEND |
    fsConstants.O_CREAT |
    O_NOFOLLOW;
  try {
    logFd = openSync(logPath, CREATE_FLAGS, 0o600);
  } catch {
    // If the file already exists (unlikely with timestamp), fall back —
    // O_NOFOLLOW still applies, so an attacker-planted symlink is rejected.
    logFd = openSync(logPath, FALLBACK_FLAGS, 0o600);
  }
}

/**
 * Append a mutation record. Synchronous to ensure the record
 * is flushed before the API response is returned to the caller.
 */
export function logMutation(record: MutationRecord): void {
  if (logFd === null) return; // Logging not initialized (tests, etc.)
  try {
    const line = JSON.stringify(record) + "\n";
    writeSync(logFd, line);
  } catch {
    // Non-critical — don't break the write operation for a log failure.
  }
}

function isOutcomeUnknown(err: unknown): boolean {
  return (
    typeof err === "object" &&
    err !== null &&
    (err as { outcomeUnknown?: unknown }).outcomeUnknown === true
  );
}

/**
 * Build a MutationRecord for an error case with sanitized error message.
 */
export function errorRecord(
  operation: MutationRecord["operation"],
  pageId: string,
  err: unknown,
  extra?: Partial<MutationRecord>,
): MutationRecord {
  return {
    timestamp: new Date().toISOString(),
    operation,
    pageId,
    error: sanitizeErrorMessage(err),
    // Duck-typed (WriteOutcomeUnknownError lives in confluence-client.ts,
    // which would make this import circular).
    ...(isOutcomeUnknown(err) ? { outcome: "unknown" as const } : {}),
    ...extra,
  };
}

/**
 * Close the log file descriptor. For use in tests and cleanup.
 */
export function closeMutationLog(): void {
  if (logFd !== null) {
    try {
      closeSync(logFd);
    } catch {
      // Ignore
    }
    logFd = null;
    logPath = null;
  }
}

/**
 * Return the current log path. For use in tests.
 */
export function getLogPath(): string | null {
  return logPath;
}
