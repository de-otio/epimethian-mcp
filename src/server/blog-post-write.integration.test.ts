/**
 * Blog-post writes (stages A2-A4 and B).
 *
 *   - A2: the space allowlist resolves a blog post's space, and fails closed
 *     when it cannot (including a pages 404 followed by a blogposts 500).
 *   - A3: side writes (labels, status, attachments, comments) are allowed on
 *     a blog post, with and without an allowlist; a new top-level footer
 *     comment names the post with `blogPostId`.
 *   - A4: add_drawio_diagram reads the page before uploading.
 *   - B: create_blog_post (draft by default, publishing always confirmed) and
 *     update_blog_post (the update_page pipeline against /blogposts).
 *   - delete_blog_post: the delete_page gates against /blogposts; trash only,
 *     drafts refused; delete_page given a blog post id names this tool.
 *   - archive_and_delete: a verified local bundle first, then the delete;
 *     every failure before the delete leaves the content untouched.
 *   - delete_pages: one confirmation for a checked batch of pages and posts.
 *   - Drafts (7.4.1): the mock answers as Confluence did when probed live.
 *     v1 attachment and content-state calls on a draft need status=draft
 *     (and refuse it on published content), a draft PUT must keep version
 *     1 (also when it publishes), and a draft takes no footer comments.
 *
 * The real confluence-client, safe-write, confirmation-token and elicitation
 * modules run against a stubbed `fetch`. Assertions are on the requests on
 * the wire (method, path, query, JSON body), not only on tool output.
 */

import { mkdtemp, mkdir, readFile, readdir, realpath, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  afterAll,
  afterEach,
  beforeAll,
  beforeEach,
  describe,
  expect,
  it,
  vi,
} from "vitest";

vi.hoisted(() => {
  process.env.CONFLUENCE_URL = "https://test.atlassian.net";
  process.env.CONFLUENCE_EMAIL = "user@test.com";
  process.env.CONFLUENCE_API_TOKEN = "test-token";
  process.env.EPIMETHIAN_WRITE_BUDGET_SESSION = "0";
  process.env.EPIMETHIAN_WRITE_BUDGET_HOURLY = "0";
  process.env.EPIMETHIAN_MUTATION_LOG = "false";
  // The publish gate must be live: no ungated / bypass overrides.
  delete process.env.EPIMETHIAN_ALLOW_UNGATED_WRITES;
  delete process.env.EPIMETHIAN_BYPASS_ELICITATION;
  delete process.env.EPIMETHIAN_DISABLE_SOFT_CONFIRM;
});

vi.mock("../shared/keychain.js", () => ({
  readFromKeychain: vi.fn().mockResolvedValue(null),
  PROFILE_NAME_RE: /^[a-z0-9][a-z0-9-]{0,62}$/,
}));

const mockRegisterTool = vi.fn();
const mockElicitInput = vi.fn();

vi.mock("@modelcontextprotocol/sdk/server/mcp.js", () => ({
  McpServer: vi.fn().mockImplementation(function () {
    return {
      connect: vi.fn().mockResolvedValue(undefined),
      registerTool: mockRegisterTool,
      server: {
        getClientVersion: () => ({ name: "test-client", version: "1.0.0" }),
        // No elicitation: confirmations take the soft (token) path.
        getClientCapabilities: () => ({}),
        elicitInput: mockElicitInput,
      },
    };
  }),
}));

vi.mock("@modelcontextprotocol/sdk/server/stdio.js", () => ({
  StdioServerTransport: vi.fn(),
}));

vi.mock("../shared/update-check.js", () => ({
  checkForUpdates: vi.fn().mockResolvedValue(null),
  getPendingUpdate: vi.fn().mockResolvedValue(null),
  clearPendingUpdate: vi.fn().mockResolvedValue(undefined),
  performUpgrade: vi.fn().mockResolvedValue("installed"),
}));

let mockSettings: Record<string, unknown> | undefined;

vi.mock("../shared/profiles.js", async (importOriginal) => {
  const actual = await importOriginal<typeof import("../shared/profiles.js")>();
  return { ...actual, getProfileSettings: vi.fn(async () => mockSettings) };
});

const mockLogMutation = vi.fn();
vi.mock("./mutation-log.js", async (importOriginal) => {
  const actual = await importOriginal<typeof import("./mutation-log.js")>();
  return { ...actual, logMutation: (...args: unknown[]) => mockLogMutation(...args) };
});

// add_attachment reads a local file; the path rules are tested elsewhere.
vi.mock("./upload-file.js", async (importOriginal) => {
  const actual = await importOriginal<typeof import("./upload-file.js")>();
  return {
    ...actual,
    readUploadFile: vi.fn(async (p: string) => ({ path: p, data: Buffer.from("file-bytes") })),
  };
});

// archive_and_delete: a switch to make bundle verification fail.
let failVerify = false;
vi.mock("./archive-bundle.js", async (importOriginal) => {
  const actual = await importOriginal<typeof import("./archive-bundle.js")>();
  return {
    ...actual,
    verifyBundle: async (...args: Parameters<typeof actual.verifyBundle>) => {
      if (failVerify) throw new actual.BundleError("injected verification failure");
      return actual.verifyBundle(...args);
    },
  };
});

const CLOUD_ID = "cloud-blog-test";

// Real client. The handlers' own getConfig() sees a profile (so the profile
// settings, and with them the allowlist, apply) and a sealed cloudId (so the
// soft-confirmation path can mint tokens). The client's internal requests
// still use the env-var configuration.
vi.mock("./confluence-client.js", async (importOriginal) => {
  const actual = await importOriginal<typeof import("./confluence-client.js")>();
  return {
    ...actual,
    validateStartup: vi.fn().mockResolvedValue(undefined),
    getConfig: vi.fn(async () => ({
      ...(await actual.getConfig()),
      profile: "blog-test",
      sealedCloudId: CLOUD_ID,
    })),
  };
});

// ---------------------------------------------------------------------------
// Fixtures
// ---------------------------------------------------------------------------

const DOCS_ID = "1001";
const OPS_ID = "1002";
const PAGE_ID = "5001"; // page in DOCS
const BLOG_ID = "7001"; // published post in DOCS
const BLOG_OPS = "7002"; // published post in OPS
const DRAFT_ID = "7003"; // draft in DOCS: visible only with status=draft
const BLOG_500 = "7004"; // /pages 404, /blogposts 500
const MISSING = "7999"; // nothing anywhere
const NEW_POST_ID = "7100";

const LONG_PARA = "<p>" + "Lorem ipsum dolor sit amet, consectetur adipiscing elit. ".repeat(6) + "</p>";
const MACRO = `<ac:structured-macro ac:name="info" ac:schema-version="1" ac:macro-id="m-1"><ac:rich-text-body><p>Note</p></ac:rich-text-body></ac:structured-macro>`;
/** One body for both the page and the blog post, so guard outcomes compare. */
const BODY =
  `<h1>Intro</h1>${LONG_PARA}<h2>Details</h2>${LONG_PARA}${MACRO}` +
  `<h2>More</h2>${LONG_PARA}<h2>End</h2>${LONG_PARA}`;

interface Item {
  id: string;
  title: string;
  spaceId: string;
  status: string;
  version: number;
  body: string;
}

let pages: Map<string, Item>;
let posts: Map<string, Item>;
type Att = { id: string; title: string; version: number };
let attachments: Map<string, Att[]>;
let states: Map<string, { name: string; color: string }>;
const isDraft = (id: string) => posts.get(id)?.status === "draft";
/** Next PUT to /blogposts/{id} answers 409 and bumps the stored version. */
let conflictOnNextBlogPut = false;
/** Next DELETE of /blogposts/{id} answers 500. */
let failNextBlogDelete = false;
/** archive_and_delete fixtures. */
type Cmt = { id: string; body: string; authorId?: string; createdAt?: string; resolutionStatus?: string; markerRef?: string };
let footerOf: Map<string, Cmt[]>;
let inlineOf: Map<string, Cmt[]>;
let repliesOf: Map<string, Cmt[]>;
let labelsOf: Map<string, string[]>;
let childrenOf: Map<string, string[]>;
let attBytes: Map<string, Uint8Array>;
/** Attachment downloads answer 500. */
let failDownloads = false;
/** Bump this content's version when its first attachment is downloaded. */
let bumpOnDownload: string | undefined;
/** Add a footer comment to this content when an attachment is downloaded. */
let addCommentOnDownload: string | undefined;

function resetFixtures(): void {
  pages = new Map([
    [PAGE_ID, { id: PAGE_ID, title: "Runbook", spaceId: DOCS_ID, status: "current", version: 4, body: BODY }],
  ]);
  posts = new Map([
    [BLOG_ID, { id: BLOG_ID, title: "Release notes", spaceId: DOCS_ID, status: "current", version: 4, body: BODY }],
    [BLOG_OPS, { id: BLOG_OPS, title: "Ops news", spaceId: OPS_ID, status: "current", version: 2, body: BODY }],
    [DRAFT_ID, { id: DRAFT_ID, title: "Coming soon", spaceId: DOCS_ID, status: "draft", version: 1, body: BODY }],
  ]);
  conflictOnNextBlogPut = false;
  failNextBlogDelete = false;
  footerOf = new Map();
  inlineOf = new Map();
  repliesOf = new Map();
  labelsOf = new Map();
  childrenOf = new Map();
  attBytes = new Map();
  failDownloads = false;
  bumpOnDownload = undefined;
  addCommentOnDownload = undefined;
  failVerify = false;
  attachments = new Map();
  states = new Map();
}

type Req = { method: string; path: string; query: URLSearchParams; body: unknown };
const requests: Req[] = [];

const json = (data: unknown, status = 200) =>
  new Response(JSON.stringify(data), {
    status,
    headers: { "content-type": "application/json" },
  });

function commentView(c: Cmt) {
  return {
    id: c.id,
    status: "current",
    version: { number: 1, ...(c.authorId ? { authorId: c.authorId } : {}), ...(c.createdAt ? { createdAt: c.createdAt } : {}) },
    body: { storage: { value: c.body } },
    ...(c.resolutionStatus ? { resolutionStatus: c.resolutionStatus } : {}),
    ...(c.markerRef ? { properties: { "inline-marker-ref": c.markerRef } } : {}),
  };
}

function view(item: Item, withBody: boolean) {
  return {
    id: item.id,
    title: item.title,
    spaceId: item.spaceId,
    status: item.status,
    version: { number: item.version },
    ...(withBody ? { body: { storage: { value: item.body } } } : {}),
  };
}

const fetchMock = vi.fn(async (input: unknown, init?: { method?: string; body?: unknown }) => {
  const url = new URL(String(input));
  const method = init?.method ?? "GET";
  let body: unknown;
  if (typeof init?.body === "string") {
    try {
      body = JSON.parse(init.body);
    } catch {
      body = init.body;
    }
  } else if (init?.body !== undefined) {
    body = "(form-data)";
  }
  const upload = init?.body instanceof FormData ? (init.body.get("file") as File | null) : null;
  requests.push({ method, path: url.pathname, query: url.searchParams, body });
  const p = url.pathname.replace(/^\/wiki\/api\/v2/, "v2:").replace(/^\/wiki\/rest\/api/, "v1:");
  const withBody = url.searchParams.has("body-format");
  let m: RegExpMatchArray | null;

  if (p === "v2:/spaces") {
    const key = url.searchParams.get("keys");
    const id = key === "DOCS" ? DOCS_ID : key === "OPS" ? OPS_ID : undefined;
    return json({ results: id ? [{ id, key, name: key, type: "global" }] : [] });
  }
  if ((m = p.match(/^v2:\/spaces\/(\d+)$/))) {
    const key = m[1] === DOCS_ID ? "DOCS" : m[1] === OPS_ID ? "OPS" : undefined;
    return key ? json({ id: m[1], key, name: key, type: "global" }) : json({ message: "nf" }, 404);
  }
  if ((m = p.match(/^v2:\/pages\/(\d+)$/))) {
    const item = pages.get(m[1]);
    if (method === "GET") return item ? json(view(item, withBody)) : json({ message: "nf" }, 404);
    if (method === "DELETE") {
      if (!item) return json({ message: "nf" }, 404);
      pages.delete(m[1]);
      return new Response(null, { status: 204 });
    }
    if (method === "PUT" && item) {
      const sent = body as { version: { number: number }; title: string; body?: { value: string } };
      item.version = sent.version.number;
      item.title = sent.title;
      if (sent.body) item.body = sent.body.value;
      return json(view(item, false));
    }
  }
  if ((m = p.match(/^v2:\/blogposts\/(\d+)$/))) {
    const id = m[1];
    if (method === "GET") {
      if (id === BLOG_500) return json({ message: "boom" }, 500);
      const item = posts.get(id);
      if (!item) return json({ message: "nf" }, 404);
      // A never-published draft is only returned when asked for by status;
      // a trashed post only when asked for as trashed.
      if (item.status !== "current" && url.searchParams.get("status") !== item.status) {
        return json({ message: "nf" }, 404);
      }
      return json(view(item, withBody));
    }
    if (method === "DELETE") {
      if (failNextBlogDelete) {
        failNextBlogDelete = false;
        return json({ message: "boom" }, 500);
      }
      const item = posts.get(id);
      if (!item) return json({ message: "nf" }, 404);
      // As on Cloud: a published post goes to the trash (no longer readable
      // as current); a draft needs draft=true and is gone for good.
      if (item.status === "draft" && url.searchParams.get("draft") !== "true") {
        return json({ message: "nf" }, 404);
      }
      if (item.status === "draft" || url.searchParams.get("purge") === "true") posts.delete(id);
      else item.status = "trashed";
      return new Response(null, { status: 204 });
    }
    if (method === "PUT") {
      const item = posts.get(id);
      if (!item) return json({ message: "nf" }, 404);
      if (conflictOnNextBlogPut) {
        conflictOnNextBlogPut = false;
        item.version += 1;
        return json({ message: "Version must be incremented" }, 409);
      }
      const sent = body as { version: { number: number }; title: string; status: string; body?: { value: string } };
      // A draft has no version history: Confluence wants 1, whether the
      // PUT keeps it a draft or publishes it (texts as seen live).
      if (item.status === "draft" && sent.version.number !== 1) {
        const title =
          sent.status === "draft"
            ? `DRAFT blogposts do not support multiple versions. Expected version: [1]. Provided version: [${sent.version.number}]`
            : `Version number must be 1 when publishing a blogpost for the first time. Provided version: [${sent.version.number}]`;
        return json({ errors: [{ status: 400, code: "BAD_REQUEST", title, detail: null }] }, 400);
      }
      item.version = sent.version.number;
      item.title = sent.title;
      item.status = sent.status;
      if (sent.body) item.body = sent.body.value;
      return json(view(item, false));
    }
  }
  if (p === "v2:/blogposts" && method === "POST") {
    const sent = body as { title: string; spaceId: string; status: string; body: { value: string } };
    const item: Item = {
      id: NEW_POST_ID,
      title: sent.title,
      spaceId: sent.spaceId,
      status: sent.status,
      version: 1,
      body: sent.body.value,
    };
    posts.set(NEW_POST_ID, item);
    return json(view(item, false));
  }
  if ((m = p.match(/^v2:\/pages\/(\d+)\/direct-children$/)) && method === "GET") {
    return json({ results: (childrenOf.get(m[1]) ?? []).map((id) => ({ id, type: "page", title: "Child", status: "current" })) });
  }
  if ((m = p.match(/^v2:\/(pages|blogposts)\/(\d+)\/(footer|inline)-comments$/)) && method === "GET") {
    const list = (m[3] === "footer" ? footerOf : inlineOf).get(m[2]) ?? [];
    return json({ results: list.map(commentView) });
  }
  if ((m = p.match(/^v2:\/(footer|inline)-comments\/(\d+)\/children$/)) && method === "GET") {
    return json({ results: (repliesOf.get(m[2]) ?? []).map(commentView) });
  }
  if ((m = p.match(/^v2:\/attachments\/(att\d+)$/)) && method === "GET") {
    for (const [container, list] of attachments) {
      const a = list.find((x) => x.id === m![1]);
      if (a) {
        const kind = posts.has(container) ? "blogPostId" : "pageId";
        return json({ id: a.id, title: a.title, fileSize: attBytes.get(a.id)?.byteLength, mediaType: "application/octet-stream", downloadLink: `/download/attachments/${container}/${a.id}`, [kind]: container });
      }
    }
    return json({ message: "nf" }, 404);
  }
  if ((m = url.pathname.match(/^\/wiki\/download\/attachments\/(\d+)\/(att\d+)$/)) && method === "GET") {
    if (failDownloads) return json({ message: "boom" }, 500);
    if (bumpOnDownload !== undefined) {
      const item = pages.get(bumpOnDownload) ?? posts.get(bumpOnDownload);
      if (item) item.version += 1;
      bumpOnDownload = undefined;
    }
    if (addCommentOnDownload !== undefined) {
      const list = footerOf.get(addCommentOnDownload) ?? [];
      footerOf.set(addCommentOnDownload, [...list, { id: "8999", body: "<p>Late comment</p>" }]);
      addCommentOnDownload = undefined;
    }
    const data = attBytes.get(m[2]);
    return data ? new Response(Uint8Array.from(data), { status: 200 }) : json({ message: "nf" }, 404);
  }
  if (p === "v2:/footer-comments" && method === "POST") {
    const target = (body as { blogPostId?: string }).blogPostId;
    if (target !== undefined && isDraft(target)) {
      return json({ errors: [{ status: 404, code: "NOT_FOUND", title: `Could not find container with id [${target}], type [blogpost], and status [current]` }] }, 404);
    }
    return json({ id: "9100", version: { number: 1 } });
  }
  // Footer comments on blog posts: 9001 on a post in DOCS, 9002 on one in OPS.
  if ((m = p.match(/^v2:\/footer-comments\/(\d+)$/)) && method === "GET") {
    if (m[1] === "9001") return json({ id: "9001", blogPostId: BLOG_ID, version: { number: 1 } });
    if (m[1] === "9002") return json({ id: "9002", blogPostId: BLOG_OPS, version: { number: 1 } });
    return json({ message: "nf" }, 404);
  }
  if ((m = p.match(/^v1:\/content\/(\d+)\/label$/))) {
    return json({ results: [] });
  }
  // v2 container reads (labels, attachments). A never-published draft is
  // not found here, like the plain /blogposts/{id} read: drafts keep using
  // v1 with the draft status query for attachments.
  if ((m = p.match(/^v2:\/(pages|blogposts)\/(\d+)\/(labels|attachments)$/)) && method === "GET") {
    const [, kind, id, what] = m;
    const found = kind === "pages" ? pages.has(id) : posts.has(id) && !isDraft(id);
    if (!found) return json({ message: "nf" }, 404);
    if (what === "labels") {
      return json({ results: (labelsOf.get(id) ?? []).map((name, i) => ({ id: String(i + 1), prefix: "global", name })) });
    }
    const name = url.searchParams.get("filename")?.toLowerCase();
    const list = attachments.get(id) ?? [];
    const hits = name ? list.filter((a) => a.title.toLowerCase() === name) : list;
    return json({
      results: hits.map((a) => ({ id: a.id, title: a.title, version: { number: a.version } })),
    });
  }
  if ((m = p.match(/^v1:\/content\/(\d+)\/state$/))) {
    const id = m[1];
    const asked = url.searchParams.get("status") ?? "current";
    if (asked !== (isDraft(id) ? "draft" : "current")) {
      return json({ statusCode: 404, message: `No content found with id : ${id} and status [${asked}]` }, 404);
    }
    if (method === "GET") return json({ contentState: states.get(id) ?? null });
    if (method === "PUT") {
      states.set(id, body as { name: string; color: string });
      // Setting a status adds a version to published content (seen live).
      const item = pages.get(id) ?? posts.get(id);
      if (item && item.status === "current") item.version += 1;
    }
    if (method === "DELETE") states.delete(id);
    return json({});
  }
  if ((m = p.match(/^v1:\/content\/(\d+)\/child\/attachment(?:\/(att\d+)\/data)?$/))) {
    const id = m[1];
    const asked = url.searchParams.get("status");
    const actual = isDraft(id) ? "draft" : "current";
    const list = attachments.get(id) ?? [];
    const shape = (a: Att) => ({ id: a.id, title: a.title, version: { number: a.version } });
    if (method === "GET") {
      // Asked with the wrong status, the listing answers 200 with nothing.
      const shown = (asked ?? "current") === actual ? list : [];
      const name = url.searchParams.get("filename")?.toLowerCase();
      const hits = name ? shown.filter((a) => a.title.toLowerCase() === name) : shown;
      return json({ results: hits.map(shape), size: hits.length });
    }
    if (method === "POST") {
      const notFound = () =>
        json({ statusCode: 404, message: `No content found with id : ContentId{id=${id}} and status [${asked ?? "current"}]` }, 404);
      if (asked === "draft" && actual === "current") return notFound();
      if (m[2]) {
        // New version of an existing attachment (live, this also works on a
        // draft without status; the client sends it anyway).
        const att = list.find((a) => a.id === m![2]);
        if (!att) return notFound();
        att.version += 1;
        return json(shape(att));
      }
      if ((asked ?? "current") !== actual) return notFound();
      const att = { id: `att${9000 + list.length}`, title: upload?.name ?? "file.txt", version: 1 };
      attachments.set(id, [...list, att]);
      return json({ results: [shape(att)] });
    }
  }
  if (p === "v1:/settings/lookandfeel" || p.startsWith("v1:/settings")) {
    return json({});
  }
  return json({ message: `unexpected ${method} ${p}` }, 404);
});

// ---------------------------------------------------------------------------
// Harness
// ---------------------------------------------------------------------------

type Result = {
  content: { type: string; text: string }[];
  isError?: boolean;
  structuredContent?: Record<string, unknown>;
};
type Handler = (args: Record<string, unknown>) => Promise<Result>;
let handlers = new Map<string, Handler>();

async function boot(settings: Record<string, unknown> | undefined): Promise<void> {
  mockSettings = settings;
  mockRegisterTool.mockClear();
  vi.resetModules();
  const { main } = await import("./index.js");
  await main();
  handlers = new Map();
  for (const c of mockRegisterTool.mock.calls) {
    const [name, , handler] = c as [string, unknown, Handler];
    handlers.set(name, handler);
  }
  // Fresh module instances after the reset: clear their state too.
  (await import("./page-cache.js")).pageCache.clear();
  (await import("./space-allowlist.js")).pageSpaceCache._resetForTest();
  (await import("./confluence-client.js"))._resetSpaceKeyCacheForTests();
  (await import("./confirmation-tokens.js"))._resetForTest();
}

async function call(tool: string, args: Record<string, unknown>) {
  const handler = handlers.get(tool);
  if (!handler) throw new Error(`${tool} is not registered`);
  const result = await handler(args);
  return {
    text: result.content.map((c) => c.text).join("\n"),
    isError: result.isError === true,
    structured: result.structuredContent,
  };
}

const writes = () => requests.filter((r) => r.method !== "GET" && r.method !== "HEAD");
const v2 = (path: string) => `/wiki/api/v2${path}`;
const v1 = (path: string) => `/wiki/rest/api${path}`;

/** Zod defaults are applied by the SDK, not the handler, so pass them. */
const UPDATE_DEFAULTS = {
  confirm_deletions: false,
  replace_body: false,
  confirm_shrinkage: false,
  confirm_structure_loss: false,
  allow_raw_html: false,
};
const createBlog = (args: Record<string, unknown>) =>
  call("create_blog_post", { space_key: "DOCS", title: "Hello", body: "<p>Hello world</p>", publish: false, allow_raw_html: false, ...args });
const updateBlog = (args: Record<string, unknown>) =>
  call("update_blog_post", { blog_post_id: BLOG_ID, title: "Release notes", version: 4, publish: false, ...UPDATE_DEFAULTS, ...args });
const updatePage = (args: Record<string, unknown>) =>
  call("update_page", { page_id: PAGE_ID, title: "Runbook", version: 4, ...UPDATE_DEFAULTS, ...args });

let errSpy: ReturnType<typeof vi.spyOn>;

beforeAll(() => {
  errSpy = vi.spyOn(console, "error").mockImplementation(() => {});
  vi.stubGlobal("fetch", fetchMock);
});

afterAll(() => {
  vi.unstubAllGlobals();
  errSpy.mockRestore();
});

beforeEach(() => {
  resetFixtures();
  fetchMock.mockClear();
  mockLogMutation.mockClear();
  mockElicitInput.mockClear();
  requests.length = 0;
});

// ---------------------------------------------------------------------------
// Stage A
// ---------------------------------------------------------------------------

describe("A2: the space allowlist resolves blog posts", () => {
  beforeAll(async () => {
    await boot({ spaces: ["DOCS"] });
  });
  beforeEach(async () => {
    (await import("./space-allowlist.js")).pageSpaceCache._resetForTest();
  });

  it("a blog post in an allowed space goes through", async () => {
    const { isError } = await call("add_label", { page_id: BLOG_ID, labels: ["x"] });
    expect(isError).toBe(false);
    // Resolution: /pages 404, then /blogposts, then the space id → key.
    const reads = requests.filter((r) => r.method === "GET").map((r) => r.path);
    expect(reads.slice(0, 3)).toEqual([
      v2(`/pages/${BLOG_ID}`),
      v2(`/blogposts/${BLOG_ID}`),
      v2(`/spaces/${DOCS_ID}`),
    ]);
    expect(writes()).toEqual([
      expect.objectContaining({ method: "POST", path: v1(`/content/${BLOG_ID}/label`), body: [{ prefix: "global", name: "x" }] }),
    ]);
  });

  it("a blog post in a disallowed space is refused with no write", async () => {
    const { text, isError } = await call("add_label", { page_id: BLOG_OPS, labels: ["x"] });
    expect(isError).toBe(true);
    expect(text).toContain('Space "OPS" is not in this profile\'s allowlist');
    expect(writes()).toEqual([]);
  });

  it("an id that resolves to nothing is refused with no write", async () => {
    const { isError } = await call("add_label", { page_id: MISSING, labels: ["x"] });
    expect(isError).toBe(true);
    expect(writes()).toEqual([]);
    // Every lookup was tried: pages, blogposts, then the draft read.
    expect(requests.map((r) => `${r.path}${r.query.get("status") ? `?status=${r.query.get("status")}` : ""}`)).toEqual([
      v2(`/pages/${MISSING}`),
      v2(`/blogposts/${MISSING}`),
      v2(`/blogposts/${MISSING}?status=draft`),
    ]);
  });

  it("a /pages 404 and a /blogposts 500 refuse the write; the post is not treated as unknown", async () => {
    const { text, isError } = await call("add_label", { page_id: BLOG_500, labels: ["x"] });
    expect(isError).toBe(true);
    expect(text).toContain("500");
    expect(writes()).toEqual([]);
    expect(requests.map((r) => r.path)).toEqual([v2(`/pages/${BLOG_500}`), v2(`/blogposts/${BLOG_500}`)]);
  });

  it("a draft blog post is resolved through the draft read and judged by its space", async () => {
    const { isError } = await call("add_label", { page_id: DRAFT_ID, labels: ["x"] });
    expect(isError).toBe(false);
    expect(requests.some((r) => r.path === v2(`/blogposts/${DRAFT_ID}`) && r.query.get("status") === "draft")).toBe(true);
    expect(writes().map((w) => w.path)).toEqual([v1(`/content/${DRAFT_ID}/label`)]);
  });

  it("create_comment: a reply to a comment on a blog post outside the allowlist is refused", async () => {
    // The parent's space comes from its blogPostId, resolved through /blogposts.
    const r = await call("create_comment", { page_id: BLOG_ID, body: "thanks", type: "footer", parent_comment_id: "9002", text_selection_match_index: 0 });
    expect(r.isError).toBe(true);
    expect(r.text).toContain('"OPS"');
    expect(requests.map((x) => x.path)).toContain(v2(`/blogposts/${BLOG_OPS}`));
    expect(writes()).toEqual([]);
  });

  it("delete_comment: a comment on a blog post outside the allowlist is refused", async () => {
    const r = await call("delete_comment", { comment_id: "9002", type: "footer" });
    expect(r.isError).toBe(true);
    expect(r.text).toContain('"OPS"');
    expect(writes()).toEqual([]);
  });

  it("a page keeps its page-only checks: update_page on an allowed blog post id still writes nothing", async () => {
    const { text, isError } = await updatePage({ page_id: BLOG_ID, body: "<p>x</p>" });
    expect(isError).toBe(true);
    expect(text).toContain(`id ${BLOG_ID} is a blog post`);
    expect(writes()).toEqual([]);
  });
});

/**
 * A3 decision: allow side writes on blog posts. Each tool, with a blog post
 * id, sends the same request it sends for a page, with or without an
 * allowlist (the allowlist only adds the space check).
 */
describe.each([
  ["no allowlist", undefined],
  ["allowlist", { spaces: ["DOCS"] }],
] as const)("A3: side writes on a blog post (%s)", (_label, settings) => {
  beforeAll(async () => {
    await boot(settings === undefined ? undefined : { ...settings });
  });

  it("add_label", async () => {
    const r = await call("add_label", { page_id: BLOG_ID, labels: ["release"] });
    expect(r.isError).toBe(false);
    expect(writes()).toEqual([
      expect.objectContaining({ method: "POST", path: v1(`/content/${BLOG_ID}/label`), body: [{ prefix: "global", name: "release" }] }),
    ]);
  });

  it("remove_label", async () => {
    const r = await call("remove_label", { page_id: BLOG_ID, label: "release" });
    expect(r.isError).toBe(false);
    const w = writes();
    expect(w).toEqual([expect.objectContaining({ method: "DELETE", path: v1(`/content/${BLOG_ID}/label`) })]);
    expect(w[0].query.get("name")).toBe("release");
  });

  it("set_page_status", async () => {
    const r = await call("set_page_status", { page_id: BLOG_ID, name: "Ready", color: "#57D9A3" });
    expect(r.isError).toBe(false);
    expect(writes()).toEqual([
      expect.objectContaining({ method: "PUT", path: v1(`/content/${BLOG_ID}/state`), body: { name: "Ready", color: "#57D9A3" } }),
    ]);
  });

  it("add_attachment", async () => {
    const r = await call("add_attachment", { page_id: BLOG_ID, file_path: "/work/file.txt", overwrite: false });
    expect(r.isError).toBe(false);
    expect(writes()).toEqual([
      expect.objectContaining({ method: "POST", path: v1(`/content/${BLOG_ID}/child/attachment`) }),
    ]);
  });

  it("create_comment: a reply is keyed by the parent comment", async () => {
    const r = await call("create_comment", { page_id: BLOG_ID, body: "thanks", type: "footer", parent_comment_id: "9001", text_selection_match_index: 0 });
    expect(r.isError).toBe(false);
    const w = writes();
    expect(w).toHaveLength(1);
    expect(w[0]).toMatchObject({ method: "POST", path: v2("/footer-comments"), body: { parentCommentId: "9001" } });
    expect(w[0].body).not.toHaveProperty("pageId");
    expect(w[0].body).not.toHaveProperty("blogPostId");
  });

  it("create_comment: a new top-level footer comment sends blogPostId, not pageId", async () => {
    const r = await call("create_comment", { page_id: BLOG_ID, body: "nice post", type: "footer", text_selection_match_index: 0 });
    expect(r.isError).toBe(false);
    const w = writes();
    expect(w).toHaveLength(1);
    expect(w[0]).toMatchObject({ method: "POST", path: v2("/footer-comments"), body: { blogPostId: BLOG_ID } });
    expect(w[0].body).not.toHaveProperty("pageId");
  });

  it("create_comment: a new top-level footer comment on a page still sends pageId", async () => {
    const r = await call("create_comment", { page_id: PAGE_ID, body: "ok", type: "footer", text_selection_match_index: 0 });
    expect(r.isError).toBe(false);
    const w = writes();
    expect(w).toHaveLength(1);
    expect(w[0]).toMatchObject({ method: "POST", path: v2("/footer-comments"), body: { pageId: PAGE_ID } });
    expect(w[0].body).not.toHaveProperty("blogPostId");
  });
});

describe("A4: add_drawio_diagram reads the page before uploading", () => {
  beforeAll(async () => {
    await boot(undefined);
  });

  const drawio = (page_id: string) =>
    call("add_drawio_diagram", {
      page_id,
      diagram_xml: "<mxfile><diagram/></mxfile>",
      diagram_name: "arch",
      append: true,
      return_macro_only: false,
    });

  it("an id that cannot be read: no upload is sent", async () => {
    const r = await drawio(MISSING);
    expect(r.isError).toBe(true);
    expect(writes()).toEqual([]);
    expect(requests.some((x) => x.path.includes("/child/attachment"))).toBe(false);
  });

  it("a blog post id: refused by name, no upload is sent", async () => {
    const r = await drawio(BLOG_ID);
    expect(r.isError).toBe(true);
    expect(r.text).toContain(`id ${BLOG_ID} is a blog post`);
    expect(writes()).toEqual([]);
  });

  it("a readable page still gets the upload and then the page update", async () => {
    const r = await drawio(PAGE_ID);
    expect(r.isError).toBe(false);
    const w = writes().map((x) => `${x.method} ${x.path}`);
    expect(w[0]).toBe(`POST ${v1(`/content/${PAGE_ID}/child/attachment`)}`);
    expect(w[1]).toBe(`PUT ${v2(`/pages/${PAGE_ID}`)}`);
  });
});

// ---------------------------------------------------------------------------
// Stage B: create_blog_post
// ---------------------------------------------------------------------------

describe("create_blog_post", () => {
  beforeAll(async () => {
    await boot(undefined);
  });

  it("by default: POST /blogposts with status draft, no confirmation, no title pre-check", async () => {
    const r = await createBlog({});
    expect(r.isError).toBe(false);
    expect(r.text).toContain(`Created DRAFT blog post ${NEW_POST_ID} in space DOCS`);
    expect(r.text).toContain("nobody was notified");
    expect(r.text).toContain("publish: true");
    expect(r.text).toContain("Type: blog post");
    expect(r.structured).toMatchObject({ kind: "written", page_id: NEW_POST_ID, new_version: 1 });
    expect(mockElicitInput).not.toHaveBeenCalled();

    const posts = writes().filter((w) => w.path === v2("/blogposts"));
    expect(posts).toHaveLength(1);
    expect(posts[0].method).toBe("POST");
    const sent = posts[0].body as Record<string, unknown>;
    expect(sent).toMatchObject({
      spaceId: DOCS_ID,
      title: "Hello",
      status: "draft",
      body: { representation: "storage" },
    });
    expect((sent.body as { value: string }).value).toContain("Hello world");
    for (const k of ["createdAt", "parentId", "subtype"]) expect(sent).not.toHaveProperty(k);
    // Never the page duplicate-title lookup, never /pages at all.
    expect(requests.some((x) => x.path.startsWith(v2("/pages")))).toBe(false);
    // Attribution goes through v1 /content/{id}, which accepts blog posts.
    expect(writes().map((w) => `${w.method} ${w.path}`)).toContain(`POST ${v1(`/content/${NEW_POST_ID}/label`)}`);
  });

  it("the mutation log records create_blog_post", async () => {
    await createBlog({});
    const ops = mockLogMutation.mock.calls.map((c) => (c[0] as { operation: string }).operation);
    expect(ops).toEqual(["create_blog_post"]);
  });

  it("publish: true with no confirmation: SOFT_CONFIRMATION_REQUIRED and no POST", async () => {
    const r = await createBlog({ publish: true });
    expect(r.isError).toBe(true);
    expect(r.text).toContain("SOFT_CONFIRMATION_REQUIRED");
    expect(r.text).toContain("Publishing emails");
    expect(r.structured).toMatchObject({ kind: "confirmation_required" });
    expect(writes()).toEqual([]);
  });

  it("publish: true with a batch token alone: still refused, no POST", async () => {
    const { mintBatchToken } = await import("./batch-tokens.js");
    const batch = mintBatchToken({ cloudId: CLOUD_ID, pageIds: ["__new_blog_post__", NEW_POST_ID], ttlSeconds: 600, maxOperations: 4 });
    const r = await createBlog({ publish: true, batch_token: batch.token });
    expect(r.isError).toBe(true);
    expect(r.text).toContain("SOFT_CONFIRMATION_REQUIRED");
    expect(writes()).toEqual([]);
  });

  it("source chained_tool_output with publish: true: refused, no POST", async () => {
    const r = await createBlog({ publish: true, source: "chained_tool_output" });
    expect(r.isError).toBe(true);
    expect(r.text).toContain("source=chained_tool_output");
    expect(r.text).toContain("publish");
    expect(writes()).toEqual([]);
  });

  it("source chained_tool_output for a draft is allowed (only publishing is a broadcast)", async () => {
    const r = await createBlog({ source: "chained_tool_output" });
    expect(r.isError).toBe(false);
    expect(writes().filter((w) => w.path === v2("/blogposts"))).toHaveLength(1);
  });

  it("publish: true, confirmed with the token: POST /blogposts with status current", async () => {
    const first = await createBlog({ publish: true });
    const token = first.structured?.confirm_token as string;
    expect(token).toBeTruthy();
    const second = await createBlog({ publish: true, confirm_token: token });
    expect(second.isError).toBe(false);
    expect(second.text).toContain(`Published blog post ${NEW_POST_ID}`);
    const posted = writes().filter((w) => w.path === v2("/blogposts"));
    expect(posted).toHaveLength(1);
    expect(posted[0].body).toMatchObject({ status: "current", title: "Hello", spaceId: DOCS_ID });
    expect(posted[0].body).not.toHaveProperty("createdAt");
  });

  it("a token minted for one post does not publish a different body", async () => {
    const first = await createBlog({ publish: true });
    const token = first.structured?.confirm_token as string;
    const second = await createBlog({ publish: true, body: "<p>Something else</p>", confirm_token: token });
    expect(second.isError).toBe(true);
    expect(second.text).toContain("no longer valid");
    expect(writes()).toEqual([]);
  });
});

describe("create_blog_post with an allowlist", () => {
  beforeAll(async () => {
    await boot({ spaces: ["DOCS"] });
  });

  it("a space outside the allowlist is refused before any request", async () => {
    const r = await createBlog({ space_key: "OPS" });
    expect(r.isError).toBe(true);
    expect(r.text).toContain('Space "OPS"');
    expect(requests).toEqual([]);
  });
});

// ---------------------------------------------------------------------------
// Stage B: update_blog_post
// ---------------------------------------------------------------------------

/**
 * The update_page content-safety guard cases, run against a page and a blog
 * post with the same body. Each must fire on both, with the same message,
 * and neither may send a PUT.
 */
const FENCE = "<<<CONFLUENCE_UNTRUSTED pageId=1 field=body>>>";
const GUARD_CASES: Array<[string, Record<string, unknown>, RegExp]> = [
  ["deletion (macro dropped, no confirm_deletions)", { body: BODY.replace(MACRO, "<p>pad</p>".repeat(20)) }, /delet|macro/i],
  ["shrinkage (>50% smaller)", { body: `<h1>Intro</h1><p>a</p>${MACRO}<h2>Details</h2><p>b</p><h2>More</h2><h2>End</h2>` }, /shrink|smaller|size/i],
  ["structure loss (headings dropped)", { body: BODY.replace(/<h2>/g, "<p>").replace(/<\/h2>/g, "</p>") }, /heading|structure/i],
  ["mixed markdown and storage", { body: `# Title\n\n- item\n\n${MACRO}` }, /BOTH Confluence storage tags/],
  ["untrusted-fence echo", { body: `${FENCE}\n${BODY}` }, /fence|untrusted/i],
  ["invented placeholder token", { body: "# Intro\n\n[[epi:T9999]]\n" }, /T9999|token|placeholder/i],
  ["empty body", { body: "<p></p>" }, /empty|shrink|smaller/i],
];

describe("update_blog_post: content-safety guards match update_page", () => {
  beforeAll(async () => {
    await boot(undefined);
  });

  for (const [name, args, pattern] of GUARD_CASES) {
    it(name, async () => {
      const page = await updatePage(args);
      const pageWrites = writes();
      requests.length = 0;
      const blog = await updateBlog(args);
      expect(page.isError, page.text).toBe(true);
      expect(blog.isError, blog.text).toBe(true);
      expect(blog.text).toMatch(pattern);
      // Same guard, same message, whatever the content type.
      expect(blog.text.replaceAll(BLOG_ID, "ID")).toBe(page.text.replaceAll(PAGE_ID, "ID"));
      expect(pageWrites).toEqual([]);
      expect(writes()).toEqual([]);
    });
  }
});

describe("update_blog_post", () => {
  beforeAll(async () => {
    await boot(undefined);
  });

  it("a plain update: GET then PUT /blogposts/{id}, status current, version + 1", async () => {
    const newBody = BODY.replace("Details", "Details (updated)");
    const r = await updateBlog({ body: newBody });
    expect(r.isError, r.text).toBe(false);
    // The PUT writes version 5; the status badge set after it is version 6,
    // and the reported version is the one the post is at.
    expect(r.text).toContain(`Updated blog post: Release notes (ID: ${BLOG_ID}, version: 6`);
    expect(r.structured).toMatchObject({ kind: "written", page_id: BLOG_ID, new_version: 6 });
    expect(mockElicitInput).not.toHaveBeenCalled();
    const read = requests.find((x) => x.method === "GET" && x.path === v2(`/blogposts/${BLOG_ID}`));
    expect(read?.query.get("body-format")).toBe("storage");
    const puts = writes().filter((w) => w.method === "PUT" && w.path.startsWith(v2("/")));
    expect(puts).toHaveLength(1);
    expect(puts[0].path).toBe(v2(`/blogposts/${BLOG_ID}`));
    expect(puts[0].body).toMatchObject({
      id: BLOG_ID,
      status: "current",
      title: "Release notes",
      version: { number: 5 },
      body: { representation: "storage" },
    });
    expect((puts[0].body as { body: { value: string } }).body.value).toContain("Details (updated)");
    expect(requests.some((x) => x.path.startsWith(v2("/pages")))).toBe(false);
  });

  it("the mutation log records update_blog_post, and the write budget is consumed once", async () => {
    const { writeBudget } = await import("./write-budget.js");
    const consume = vi.spyOn(writeBudget, "consume");
    try {
      const r = await updateBlog({ body: BODY.replace("Details", "Details 2") });
      expect(r.isError, r.text).toBe(false);
      expect(consume).toHaveBeenCalledTimes(1);
    } finally {
      consume.mockRestore();
    }
    const records = mockLogMutation.mock.calls.map((c) => c[0] as { operation: string; pageId: string; oldVersion?: number; newVersion?: number });
    expect(records).toHaveLength(1);
    expect(records[0]).toMatchObject({ operation: "update_blog_post", pageId: BLOG_ID, oldVersion: 4, newVersion: 5 });
  });

  it("a stale version gives a conflict, and the re-read goes to /blogposts/{id}", async () => {
    conflictOnNextBlogPut = true;
    const r = await updateBlog({ body: BODY.replace("Details", "Details 3") });
    expect(r.isError).toBe(true);
    expect(r.text).toContain("Version conflict");
    expect(r.text).toContain("version 5");
    const afterPut = requests.slice(requests.findIndex((x) => x.method === "PUT") + 1);
    expect(afterPut.map((x) => `${x.method} ${x.path}`)).toEqual([`GET ${v2(`/blogposts/${BLOG_ID}`)}`]);
    expect(requests.some((x) => x.path.startsWith(v2("/pages")))).toBe(false);
    expect(mockLogMutation.mock.calls.map((c) => (c[0] as { operation: string }).operation)).toEqual(["update_blog_post"]);
  });

  it("a page id is refused by name, with no PUT", async () => {
    const r = await updateBlog({ blog_post_id: PAGE_ID, body: "<p>x</p>" });
    expect(r.isError).toBe(true);
    expect(r.text).toContain(`id ${PAGE_ID} is a page, not a blog post`);
    expect(r.text).toContain("update_page");
    expect(writes()).toEqual([]);
  });

  it("a blog post id given to update_page is refused, with no PUT", async () => {
    const r = await updatePage({ page_id: BLOG_ID, body: "<p>x</p>" });
    expect(r.isError).toBe(true);
    expect(r.text).toContain(`id ${BLOG_ID} is a blog post`);
    expect(writes()).toEqual([]);
  });

  it("a destructive flag goes through the gate (soft confirmation), with no PUT", async () => {
    const r = await updateBlog({ body: "<p>short</p>", replace_body: true, confirm_shrinkage: true });
    expect(r.isError).toBe(true);
    expect(r.text).toContain("SOFT_CONFIRMATION_REQUIRED");
    expect(writes()).toEqual([]);
  });

  it("a title-only update re-sends the current body (the blog PUT requires one)", async () => {
    const r = await updateBlog({ title: "Release notes v2" });
    expect(r.isError, r.text).toBe(false);
    expect(r.text).toContain("title only");
    const put = writes().find((w) => w.method === "PUT");
    expect(put?.body).toMatchObject({ title: "Release notes v2", status: "current", body: { value: BODY } });
  });

  it("the blog body is never cached in pageCache", async () => {
    const { pageCache } = await import("./page-cache.js");
    await updateBlog({ body: BODY.replace("Details", "Details 4") });
    expect(pageCache.has(BLOG_ID)).toBeUndefined();
    expect(pageCache.getSnapshot(BLOG_ID, 4)).toBeUndefined();
  });
});

describe("update_blog_post: drafts and publishing", () => {
  beforeAll(async () => {
    await boot(undefined);
  });

  const updateDraft = (args: Record<string, unknown>) =>
    updateBlog({ blog_post_id: DRAFT_ID, title: "Coming soon", version: 1, ...args });

  it("a draft is read through status=draft and stays a draft without publish", async () => {
    const r = await updateDraft({ body: BODY.replace("Details", "Draft details") });
    expect(r.isError, r.text).toBe(false);
    expect(r.text).toContain("still a draft");
    expect(mockElicitInput).not.toHaveBeenCalled();
    expect(requests.some((x) => x.path === v2(`/blogposts/${DRAFT_ID}`) && x.query.get("status") === "draft" && x.query.get("body-format") === "storage")).toBe(true);
    const put = writes().find((w) => w.method === "PUT" && w.path.startsWith(v2("/blogposts")));
    expect(put?.path).toBe(v2(`/blogposts/${DRAFT_ID}`));
    // A draft keeps version 1 (Confluence refuses 2 with a 400).
    expect(put?.body).toMatchObject({ status: "draft", version: { number: 1 } });
    expect(r.structured?.new_version).toBe(1);
    expect(r.text).toContain("version: 1,");
    // The status badge on a draft is set with status=draft.
    const badge = writes().find((w) => w.path === v1(`/content/${DRAFT_ID}/state`));
    if (badge) expect(badge.query.get("status")).toBe("draft");
  });

  it("a second edit of the same draft also sends version 1", async () => {
    const one = await updateDraft({ body: BODY.replace("Details", "Draft one") });
    expect(one.isError, one.text).toBe(false);
    const two = await updateDraft({ body: BODY.replace("Details", "Draft two") });
    expect(two.isError, two.text).toBe(false);
    const puts = writes().filter((w) => w.method === "PUT" && w.path === v2(`/blogposts/${DRAFT_ID}`));
    expect(puts.map((w) => (w.body as { version: { number: number } }).version.number)).toEqual([1, 1]);
    expect(posts.get(DRAFT_ID)?.body).toContain("Draft two");
  });

  it("publish: true on a draft with no confirmation: SOFT_CONFIRMATION_REQUIRED and no PUT", async () => {
    const r = await updateDraft({ publish: true });
    expect(r.isError).toBe(true);
    expect(r.text).toContain("SOFT_CONFIRMATION_REQUIRED");
    expect(r.text).toContain(`Publish blog post ${DRAFT_ID}`);
    expect(r.text).toContain("in space DOCS");
    expect(writes()).toEqual([]);
  });

  it("publish: true with a batch token for the post: still refused, no PUT", async () => {
    const { mintBatchToken } = await import("./batch-tokens.js");
    const batch = mintBatchToken({ cloudId: CLOUD_ID, pageIds: [DRAFT_ID], ttlSeconds: 600, maxOperations: 2 });
    const r = await updateDraft({ publish: true, batch_token: batch.token });
    expect(r.isError).toBe(true);
    expect(r.text).toContain("SOFT_CONFIRMATION_REQUIRED");
    expect(writes()).toEqual([]);
  });

  it("publish: true with source chained_tool_output: refused, no PUT", async () => {
    const r = await updateDraft({ publish: true, source: "chained_tool_output" });
    expect(r.isError).toBe(true);
    expect(r.text).toContain("source=chained_tool_output");
    expect(writes()).toEqual([]);
  });

  it("publish: true, confirmed: PUT with status current even though the body is unchanged", async () => {
    const first = await updateDraft({ publish: true });
    const token = first.structured?.confirm_token as string;
    expect(token).toBeTruthy();
    const second = await updateDraft({ publish: true, confirm_token: token });
    expect(second.isError, second.text).toBe(false);
    expect(second.text).toContain(`Published blog post: Coming soon (ID: ${DRAFT_ID}`);
    const puts = writes().filter((w) => w.method === "PUT" && w.path === v2(`/blogposts/${DRAFT_ID}`));
    expect(puts).toHaveLength(1);
    // The first publish of a draft must also send version 1.
    expect(puts[0].body).toMatchObject({ status: "current", version: { number: 1 }, body: { value: BODY } });
    // Version 1 is the publish, version 2 the status badge.
    expect(second.structured?.new_version).toBe(2);
    expect(posts.get(DRAFT_ID)?.status).toBe("current");
  });

  it("the reported version is the one the post is at after the status badge", async () => {
    const first = await updateDraft({ publish: true });
    const token = first.structured?.confirm_token as string;
    const second = await updateDraft({ publish: true, confirm_token: token });
    expect(second.isError, second.text).toBe(false);
    const badge = writes().filter((w) => w.method === "PUT" && w.path === v1(`/content/${DRAFT_ID}/state`));
    expect(badge).toHaveLength(1);
    // Published at 1, then the badge made version 2: the next update needs 2.
    expect(posts.get(DRAFT_ID)?.version).toBe(2);
    expect(second.structured?.new_version).toBe(2);
    const next = await updateBlog({ blog_post_id: DRAFT_ID, title: "Coming soon", version: 2, body: BODY.replace("Details", "After") });
    expect(next.isError, next.text).toBe(false);
  });

  it("a publish token is bound to the title", async () => {
    const first = await updateDraft({ publish: true });
    const token = first.structured?.confirm_token as string;
    expect(token).toBeTruthy();
    const second = await updateDraft({ publish: true, title: "A different headline", confirm_token: token });
    expect(second.isError).toBe(true);
    expect(second.text).toContain("no longer valid");
    expect(writes()).toEqual([]);
    expect(posts.get(DRAFT_ID)?.status).toBe("draft");
  });

  it("a publish token is refused after the draft body changed (a draft stays at version 1)", async () => {
    const first = await updateDraft({ publish: true });
    const token = first.structured?.confirm_token as string;
    expect(token).toBeTruthy();
    // Someone edits the draft: the version number cannot tell.
    posts.get(DRAFT_ID)!.body = BODY.replace("Details", "Changed by someone else");
    const second = await updateDraft({ publish: true, confirm_token: token });
    expect(second.isError).toBe(true);
    expect(second.text).toContain("no longer valid");
    expect(writes()).toEqual([]);
    expect(posts.get(DRAFT_ID)?.status).toBe("draft");
  });

  it("a publish token does not cover a plain update (and vice versa it is bound to publishing)", async () => {
    const first = await updateDraft({ publish: true });
    const token = first.structured?.confirm_token as string;
    // Same post, same version, but a destructive update that does not publish.
    const r = await updateDraft({ body: "<p>tiny</p>", replace_body: true, confirm_token: token });
    expect(r.isError).toBe(true);
    expect(r.text).toContain("no longer valid");
    expect(writes()).toEqual([]);
  });

  it("publish: true on an already published post is a plain update (no gate)", async () => {
    const r = await updateBlog({ publish: true, body: BODY.replace("Details", "Details 5") });
    expect(r.isError, r.text).toBe(false);
    expect(r.text).toContain("Updated blog post");
    const put = writes().find((w) => w.method === "PUT");
    expect(put?.body).toMatchObject({ status: "current" });
  });
});

describe("drafts: attachments, status and comments", () => {
  beforeAll(async () => {
    await boot(undefined);
  });

  const attachmentRequests = () => requests.filter((r) => r.path.includes("/child/attachment"));

  it("add_attachment on a draft uploads with status=draft, and get_attachments lists the file", async () => {
    const r = await call("add_attachment", { page_id: DRAFT_ID, file_path: "/work/diagram.png", overwrite: false });
    expect(r.isError, r.text).toBe(false);
    const post = writes().find((w) => w.path === v1(`/content/${DRAFT_ID}/child/attachment`));
    expect(post?.method).toBe("POST");
    expect(post?.query.get("status")).toBe("draft");

    const list = await call("get_attachments", { page_id: DRAFT_ID, limit: 25 });
    expect(list.isError, list.text).toBe(false);
    expect(list.text).toContain("diagram.png");
    const get = requests.filter((x) => x.method === "GET" && x.path === v1(`/content/${DRAFT_ID}/child/attachment`));
    expect(get.at(-1)?.query.get("status")).toBe("draft");
  });

  it("add_attachment with overwrite on a draft: the lookup and the new version both carry status=draft", async () => {
    attachments.set(DRAFT_ID, [{ id: "att501", title: "diagram.png", version: 1 }]);
    const args = { page_id: DRAFT_ID, file_path: "/work/diagram.png", overwrite: true };
    const first = await call("add_attachment", args);
    const token = first.structured?.confirm_token as string | undefined;
    const r = token ? await call("add_attachment", { ...args, confirm_token: token }) : first;
    expect(r.isError, r.text).toBe(false);
    expect(r.text).toContain("v1 → v2");
    const lookups = requests.filter((x) => x.method === "GET" && x.path === v1(`/content/${DRAFT_ID}/child/attachment`));
    expect(lookups.length).toBeGreaterThan(0);
    for (const l of lookups) expect(l.query.get("status")).toBe("draft");
    const data = writes().find((w) => w.path === v1(`/content/${DRAFT_ID}/child/attachment/att501/data`));
    expect(data?.query.get("status")).toBe("draft");
    expect(attachments.get(DRAFT_ID)?.[0].version).toBe(2);
  });

  it.each([
    ["a page", PAGE_ID],
    ["a published post", BLOG_ID],
  ])("add_attachment and get_attachments on %s send no draft status", async (_l, id) => {
    const r = await call("add_attachment", { page_id: id, file_path: "/work/file.txt", overwrite: false });
    expect(r.isError, r.text).toBe(false);
    const list = await call("get_attachments", { page_id: id, limit: 25 });
    expect(list.isError, list.text).toBe(false);
    expect(list.text).toContain("file.txt");
    // The upload is v1 and sends no status; the v2 listing asks for current
    // attachments only (never draft).
    expect(attachmentRequests().length).toBeGreaterThan(0);
    for (const x of attachmentRequests()) expect(x.query.has("status")).toBe(false);
    const segment = id === PAGE_ID ? "pages" : "blogposts";
    const listing = requests.filter((x) => x.method === "GET" && x.path === v2(`/${segment}/${id}/attachments`));
    expect(listing.length).toBeGreaterThan(0);
    for (const x of listing) expect(x.query.get("status")).toBe("current");
  });

  it("a failed status lookup uploads nothing", async () => {
    const r = await call("add_attachment", { page_id: BLOG_500, file_path: "/work/file.txt", overwrite: false });
    expect(r.isError).toBe(true);
    expect(writes()).toEqual([]);
  });

  it("set_page_status, get_page_status and remove_page_status work on a draft", async () => {
    const set = await call("set_page_status", { page_id: DRAFT_ID, name: "Ready", color: "#57D9A3" });
    expect(set.isError, set.text).toBe(false);
    const put = writes().find((w) => w.method === "PUT" && w.path === v1(`/content/${DRAFT_ID}/state`));
    expect(put?.query.get("status")).toBe("draft");
    expect(states.get(DRAFT_ID)).toEqual({ name: "Ready", color: "#57D9A3" });

    const get = await call("get_page_status", { page_id: DRAFT_ID });
    expect(get.text).toContain("Ready");

    const del = await call("remove_page_status", { page_id: DRAFT_ID });
    expect(del.isError, del.text).toBe(false);
    expect(del.text).not.toContain("no-op");
    expect(states.has(DRAFT_ID)).toBe(false);
  });

  it("set_page_status on a published post still sends status=current", async () => {
    const r = await call("set_page_status", { page_id: BLOG_ID, name: "Ready", color: "#57D9A3" });
    expect(r.isError, r.text).toBe(false);
    const put = writes().find((w) => w.method === "PUT" && w.path === v1(`/content/${BLOG_ID}/state`));
    expect(put?.query.get("status")).toBe("current");
  });

  it("create_comment on a draft says drafts take no comments", async () => {
    const r = await call("create_comment", { page_id: DRAFT_ID, body: "early", type: "footer", text_selection_match_index: 0 });
    expect(r.isError).toBe(true);
    expect(r.text).toContain("is a draft");
    expect(r.text).toContain("Nothing was posted");
  });

  it("create_blog_post as a draft sets the status badge with status=draft", async () => {
    posts.delete(NEW_POST_ID);
    const r = await createBlog({});
    expect(r.isError, r.text).toBe(false);
    expect(r.text).not.toContain("Could not apply");
    for (const w of writes().filter((x) => x.path === v1(`/content/${NEW_POST_ID}/state`))) {
      expect(w.query.get("status")).toBe("draft");
    }
  });
});

describe("tool allowlist: denying create_blog_post", () => {
  it("the tool is not registered, and create_page still is", async () => {
    await boot({ denied_tools: ["create_blog_post"] });
    expect(handlers.has("create_blog_post")).toBe(false);
    expect(handlers.has("update_blog_post")).toBe(true);
    expect(handlers.has("create_page")).toBe(true);
  });
});

// ---------------------------------------------------------------------------
// delete_blog_post
// ---------------------------------------------------------------------------

const deleteBlog = (args: Record<string, unknown>) =>
  call("delete_blog_post", { blog_post_id: BLOG_ID, version: 4, ...args });

/** First call mints a soft-confirmation token; the second spends it. */
async function deleteBlogConfirmed(args: Record<string, unknown>) {
  const first = await deleteBlog(args);
  expect(first.structured?.kind).toBe("confirmation_required");
  const token = first.structured?.confirm_token as string;
  return deleteBlog({ ...args, confirm_token: token });
}

const deletes = () => writes().filter((r) => r.method === "DELETE");

describe("delete_blog_post", () => {
  beforeAll(async () => {
    await boot(undefined);
  });

  it("moves a published post to the trash after confirmation, with no query parameters", async () => {
    const r = await deleteBlogConfirmed({});
    expect(r.isError).toBe(false);
    expect(r.structured).toEqual({ kind: "deleted", page_id: BLOG_ID, last_version: 4 });
    expect(r.text).toContain("moved to the trash");
    expect(deletes()).toHaveLength(1);
    expect(deletes()[0].path).toBe(v2(`/blogposts/${BLOG_ID}`));
    // Never purge, never the draft path.
    expect([...deletes()[0].query.keys()]).toEqual([]);
    expect(posts.get(BLOG_ID)?.status).toBe("trashed");
    expect(mockLogMutation).toHaveBeenCalledWith(
      expect.objectContaining({ operation: "delete_blog_post", pageId: BLOG_ID, oldVersion: 4 }),
    );
  });

  it("asks for confirmation first and sends nothing until then", async () => {
    const r = await deleteBlog({});
    expect(r.structured?.kind).toBe("confirmation_required");
    expect(writes()).toEqual([]);
  });

  it("refuses a stale version before asking, and sends no DELETE", async () => {
    const r = await deleteBlog({ version: 3 });
    expect(r.isError).toBe(true);
    expect(r.text).toMatch(/version 4/);
    expect(r.structured?.kind).not.toBe("confirmation_required");
    expect(writes()).toEqual([]);
  });

  it("refuses when the post changed between confirmation and delete", async () => {
    const first = await deleteBlog({});
    const token = first.structured?.confirm_token as string;
    posts.get(BLOG_ID)!.version = 5;
    const r = await deleteBlog({ confirm_token: token });
    expect(r.isError).toBe(true);
    expect(deletes()).toEqual([]);
    expect(posts.get(BLOG_ID)?.status).toBe("current");
  });

  it("does not accept a token minted for another version", async () => {
    const first = await deleteBlog({});
    const token = first.structured?.confirm_token as string;
    posts.get(BLOG_ID)!.version = 5;
    const r = await deleteBlog({ version: 5, confirm_token: token });
    expect(r.isError).toBe(true);
    expect(deletes()).toEqual([]);
  });

  it("refuses source=chained_tool_output without asking or deleting", async () => {
    const r = await deleteBlog({ source: "chained_tool_output" });
    expect(r.isError).toBe(true);
    expect(r.structured?.kind).not.toBe("confirmation_required");
    expect(writes()).toEqual([]);
  });

  it("given a page id, says so, names delete_page, and deletes nothing", async () => {
    const r = await deleteBlog({ blog_post_id: PAGE_ID });
    expect(r.isError).toBe(true);
    expect(r.text).toContain(`id ${PAGE_ID} is a page`);
    expect(r.text).toContain("delete_page");
    expect(writes()).toEqual([]);
    expect(pages.has(PAGE_ID)).toBe(true);
  });

  it("refuses a draft (Confluence would delete it permanently)", async () => {
    const r = await deleteBlog({ blog_post_id: DRAFT_ID, version: 1 });
    expect(r.isError).toBe(true);
    expect(r.text).toMatch(/draft/i);
    expect(writes()).toEqual([]);
    expect(posts.has(DRAFT_ID)).toBe(true);
  });

  it("an unknown id is a not-found and sends no DELETE", async () => {
    const r = await deleteBlog({ blog_post_id: MISSING, version: 1 });
    expect(r.isError).toBe(true);
    expect(writes()).toEqual([]);
  });

  it("a failed DELETE is reported as an error and logged", async () => {
    const first = await deleteBlog({});
    failNextBlogDelete = true;
    const r = await deleteBlog({ confirm_token: first.structured?.confirm_token as string });
    expect(r.isError).toBe(true);
    expect(posts.get(BLOG_ID)?.status).toBe("current");
  });

  it("a confirm_token is single-use", async () => {
    const first = await deleteBlog({});
    const token = first.structured?.confirm_token as string;
    // Restore a fresh post with the same id and version after the delete.
    expect((await deleteBlog({ confirm_token: token })).isError).toBe(false);
    posts.set(BLOG_ID, { id: BLOG_ID, title: "Release notes", spaceId: DOCS_ID, status: "current", version: 4, body: BODY });
    const again = await deleteBlog({ confirm_token: token });
    expect(again.isError || again.structured?.kind === "confirmation_required").toBe(true);
    expect(deletes()).toHaveLength(1);
  });
});

describe("delete_blog_post: batch_token", () => {
  beforeAll(async () => {
    await boot(undefined);
  });

  async function mintBatch(ids: string[]): Promise<string> {
    const args = { page_ids: ids, ttl_seconds: 900, reason: "Retire old release notes" };
    const first = await call("authorise_destructive_writes", args);
    const second = await call("authorise_destructive_writes", { ...args, confirm_token: first.structured?.confirm_token });
    return second.structured?.batch_token as string;
  }

  it("a batch_token covering the post skips the per-call prompt", async () => {
    const batch = await mintBatch([BLOG_ID]);
    const r = await deleteBlog({ batch_token: batch });
    expect(r.isError).toBe(false);
    expect(r.structured?.kind).toBe("deleted");
    expect(deletes()).toHaveLength(1);
  });

  it("a batch_token for another id falls back to the per-call prompt", async () => {
    const batch = await mintBatch([BLOG_OPS]);
    const r = await deleteBlog({ batch_token: batch });
    expect(r.structured?.kind).toBe("confirmation_required");
    expect(deletes()).toEqual([]);
  });
});

describe("delete_blog_post: space allowlist", () => {
  beforeAll(async () => {
    await boot({ spaces: ["DOCS"] });
  });
  beforeEach(async () => {
    (await import("./space-allowlist.js")).pageSpaceCache._resetForTest();
  });

  it("refuses a post outside the allowed spaces without asking", async () => {
    const r = await deleteBlog({ blog_post_id: BLOG_OPS, version: 2 });
    expect(r.isError).toBe(true);
    expect(r.structured?.kind).not.toBe("confirmation_required");
    expect(writes()).toEqual([]);
  });

  it("allows a post inside the allowed spaces", async () => {
    const r = await deleteBlogConfirmed({});
    expect(r.isError).toBe(false);
  });
});

describe("delete_page given a blog post id", () => {
  beforeAll(async () => {
    await boot(undefined);
  });

  it("names delete_blog_post and deletes nothing", async () => {
    const first = await call("delete_page", { page_id: BLOG_ID, version: 4 });
    const token = first.structured?.confirm_token as string | undefined;
    const r = token ? await call("delete_page", { page_id: BLOG_ID, version: 4, confirm_token: token }) : first;
    expect(r.isError).toBe(true);
    expect(r.text).toContain(`id ${BLOG_ID} is a blog post`);
    expect(r.text).toContain("delete_blog_post");
    expect(deletes()).toEqual([]);
    expect(posts.get(BLOG_ID)?.status).toBe("current");
  });
});

// ---------------------------------------------------------------------------
// archive_and_delete
// ---------------------------------------------------------------------------

describe("archive_and_delete", () => {
  let root: string;
  let out: string;
  let cwdSpy: ReturnType<typeof vi.spyOn>;

  beforeAll(async () => {
    await boot(undefined);
  });
  beforeEach(async () => {
    root = await realpath(await mkdtemp(join(tmpdir(), "archive-it-")));
    out = join(root, "archive");
    await mkdir(out);
    cwdSpy = vi.spyOn(process, "cwd").mockReturnValue(root);
    // A blog post with a label, an attachment, a footer comment with a
    // reply, and an inline comment on a highlighted passage.
    posts.get(BLOG_ID)!.body =
      BODY + `<p>See <ac:inline-comment-marker ac:ref="ref-1">this passage</ac:inline-comment-marker>.</p>`;
    labelsOf.set(BLOG_ID, ["release"]);
    attachments.set(BLOG_ID, [{ id: "att5001", title: "diagram.drawio", version: 2 }]);
    attBytes.set("att5001", new TextEncoder().encode("<mxfile/>"));
    footerOf.set(BLOG_ID, [{ id: "8001", body: "<p>Nice post</p>", authorId: "acc-1", createdAt: "2026-11-01T10:00:00Z" }]);
    repliesOf.set("8001", [{ id: "8002", body: "<p>Thanks</p>", authorId: "acc-2" }]);
    inlineOf.set(BLOG_ID, [{ id: "8003", body: "<p>Typo here</p>", resolutionStatus: "open", markerRef: "ref-1" }]);
  });
  afterEach(async () => {
    cwdSpy.mockRestore();
    await rm(root, { recursive: true, force: true });
  });

  const archive = (args: Record<string, unknown>) =>
    call("archive_and_delete", { content_id: BLOG_ID, version: 4, output_dir: out, ...args });
  async function archiveConfirmed(args: Record<string, unknown>) {
    const first = await archive(args);
    expect(first.structured?.kind, first.text).toBe("confirmation_required");
    return archive({ ...args, confirm_token: first.structured?.confirm_token });
  }
  const slugDir = (id: string, title: string) =>
    join(out, `${title.toLowerCase().replace(/[^a-z0-9]+/g, "-")}-${id}`);

  it("blog post: writes a verified bundle, then moves the post to the trash", async () => {
    const r = await archiveConfirmed({});
    expect(r.isError, r.text).toBe(false);
    const dir = slugDir(BLOG_ID, "Release notes");
    expect(r.structured).toMatchObject({
      kind: "archived_and_deleted",
      page_id: BLOG_ID,
      content_type: "blogpost",
      bundle_path: dir,
      attachment_count: 1,
      file_count: 5,
      disposition: "trashed",
    });
    expect(await readdir(out)).toEqual(["release-notes-7001"]);
    expect(await readFile(join(dir, "storage.xhtml"), "utf8")).toBe(posts.get(BLOG_ID)!.body);
    expect(await readFile(join(dir, "attachments", "diagram.drawio"), "utf8")).toBe("<mxfile/>");
    const comments = await readFile(join(dir, "comments.md"), "utf8");
    expect(comments).toContain("author acc-1");
    expect(comments).toContain("Thanks");
    expect(comments).toContain("> Highlighted passage: this passage");
    const meta = JSON.parse(await readFile(join(dir, "metadata.json"), "utf8"));
    expect(meta).toMatchObject({ id: BLOG_ID, type: "blogpost", version: 4, labels: ["release"], space: { key: "DOCS" } });
    expect(meta.comments).toEqual({ footer: 2, inline: 1 });
    expect(meta.not_included.join(" ")).toMatch(/version history/);
    // The delete went to /blogposts without purge, after the bundle existed.
    expect(deletes()).toHaveLength(1);
    expect(deletes()[0].path).toBe(v2(`/blogposts/${BLOG_ID}`));
    expect([...deletes()[0].query.keys()]).toEqual([]);
    expect(posts.get(BLOG_ID)?.status).toBe("trashed");
  });

  it("page: archives and deletes through /pages", async () => {
    const r = await archiveConfirmed({ content_id: PAGE_ID });
    expect(r.isError, r.text).toBe(false);
    expect(r.structured?.content_type).toBe("page");
    expect(deletes().map((d) => d.path)).toEqual([v2(`/pages/${PAGE_ID}`)]);
    expect(pages.has(PAGE_ID)).toBe(false);
  });

  it("the prompt names type, title, space and bundle path; nothing is written before confirmation", async () => {
    const first = await archive({});
    expect(first.structured?.kind).toBe("confirmation_required");
    const summary = String(first.structured?.human_summary ?? first.text);
    expect(summary).toContain("blog post");
    expect(summary).toContain('"Release notes"');
    expect(summary).toContain("DOCS");
    expect(summary).toContain(slugDir(BLOG_ID, "Release notes"));
    expect(writes()).toEqual([]);
    expect(await readdir(out)).toEqual([]);
  });

  it("refuses a stale version: no prompt, no files, no delete", async () => {
    const r = await archive({ version: 3 });
    expect(r.isError).toBe(true);
    expect(r.structured?.kind).not.toBe("confirmation_required");
    expect(await readdir(out)).toEqual([]);
    expect(writes()).toEqual([]);
  });

  it("a failed attachment download (build failure) deletes nothing and leaves the partial bundle", async () => {
    const first = await archive({});
    failDownloads = true;
    const r = await archive({ confirm_token: first.structured?.confirm_token });
    expect(r.isError).toBe(true);
    expect(r.text).toContain("nothing was deleted");
    expect(await readdir(out)).toEqual(["release-notes-7001.partial"]);
    expect(deletes()).toEqual([]);
    expect(posts.get(BLOG_ID)?.status).toBe("current");
  });

  it("a verification failure deletes nothing", async () => {
    const first = await archive({});
    failVerify = true;
    const r = await archive({ confirm_token: first.structured?.confirm_token });
    expect(r.isError).toBe(true);
    expect(r.text).toContain("injected verification failure");
    expect(deletes()).toEqual([]);
    expect(posts.get(BLOG_ID)?.status).toBe("current");
  });

  it("a delete failure keeps the bundle and reports both facts", async () => {
    const first = await archive({});
    failNextBlogDelete = true;
    const r = await archive({ confirm_token: first.structured?.confirm_token });
    expect(r.isError).toBe(true);
    expect(r.text).toContain("is kept");
    expect(r.text).toContain("The delete failed");
    expect(await readdir(out)).toEqual(["release-notes-7001"]);
    expect(posts.get(BLOG_ID)?.status).toBe("current");
  });

  it("content that changes while archiving is not deleted; the bundle is kept and called stale", async () => {
    const first = await archive({});
    bumpOnDownload = BLOG_ID;
    const r = await archive({ confirm_token: first.structured?.confirm_token });
    expect(r.isError).toBe(true);
    expect(r.text).toMatch(/stale/);
    expect(await readdir(out)).toEqual(["release-notes-7001"]);
    expect(deletes()).toEqual([]);
  });

  it("a comment added while archiving (no version change) also stops the delete", async () => {
    const first = await archive({});
    // Attachments are downloaded after the comments were read.
    addCommentOnDownload = BLOG_ID;
    const r = await archive({ confirm_token: first.structured?.confirm_token });
    expect(r.isError).toBe(true);
    expect(r.text).toMatch(/comments or labels changed/);
    expect(r.text).toMatch(/stale/);
    expect(deletes()).toEqual([]);
  });

  it("refuses source=chained_tool_output, drafts, pages with children, an existing bundle and paths outside cwd", async () => {
    expect((await archive({ source: "chained_tool_output" })).isError).toBe(true);
    expect((await archive({ content_id: DRAFT_ID, version: 1 })).isError).toBe(true);
    childrenOf.set(PAGE_ID, ["5002"]);
    const kids = await archive({ content_id: PAGE_ID });
    expect(kids.isError).toBe(true);
    expect(kids.text).toMatch(/child pages/);
    await mkdir(slugDir(BLOG_ID, "Release notes"));
    const existing = await archive({});
    expect(existing.isError).toBe(true);
    expect(existing.text).toMatch(/already exists/);
    expect((await archive({ output_dir: tmpdir() })).isError).toBe(true);
    await mkdir(join(root, ".hidden"));
    expect((await archive({ output_dir: join(root, ".hidden") })).isError).toBe(true);
    expect((await archive({ output_dir: join(root, "missing") })).isError).toBe(true);
    expect(writes()).toEqual([]);
  });

  it("a token minted for one output_dir does not authorise another", async () => {
    const first = await archive({});
    const other = join(root, "elsewhere");
    await mkdir(other);
    const r = await archive({ output_dir: other, confirm_token: first.structured?.confirm_token });
    expect(r.isError || r.structured?.kind === "confirmation_required").toBe(true);
    expect(deletes()).toEqual([]);
  });

  it("round trip: a post re-created from storage.xhtml has the same storage format", async () => {
    const original = posts.get(BLOG_ID)!.body;
    const r = await archiveConfirmed({});
    expect(r.isError, r.text).toBe(false);
    const storage = await readFile(join(String(r.structured?.bundle_path), "storage.xhtml"), "utf8");
    const created = await createBlog({ title: "Release notes", body: storage });
    expect(created.isError, created.text).toBe(false);
    expect(posts.get(NEW_POST_ID)?.body).toBe(original);
  });
});

// ---------------------------------------------------------------------------
// delete_pages
// ---------------------------------------------------------------------------

describe("delete_pages", () => {
  beforeAll(async () => {
    await boot(undefined);
  });

  const batch = [
    { content_id: PAGE_ID, version: 4 },
    { content_id: BLOG_ID, version: 4 },
    { content_id: BLOG_OPS, version: 2 },
  ];
  const delMany = (args: Record<string, unknown>) => call("delete_pages", { items: batch, ...args });

  it("one confirmation deletes every item, pages through /pages and posts through /blogposts", async () => {
    const first = await delMany({});
    expect(first.structured?.kind).toBe("confirmation_required");
    expect(writes()).toEqual([]);
    const summary = String(first.structured?.human_summary ?? first.text);
    for (const want of [PAGE_ID, BLOG_ID, BLOG_OPS, '"Runbook"', '"Release notes"', "OPS", "blog post", "page", "3 items"]) {
      expect(summary).toContain(want);
    }
    const r = await delMany({ confirm_token: first.structured?.confirm_token });
    expect(r.isError, r.text).toBe(false);
    expect(r.structured).toEqual({
      kind: "deleted_batch",
      deleted: [
        { id: PAGE_ID, type: "page", last_version: 4 },
        { id: BLOG_ID, type: "blogpost", last_version: 4 },
        { id: BLOG_OPS, type: "blogpost", last_version: 2 },
      ],
      failed: [],
    });
    expect(deletes().map((d) => d.path)).toEqual([
      v2(`/pages/${PAGE_ID}`),
      v2(`/blogposts/${BLOG_ID}`),
      v2(`/blogposts/${BLOG_OPS}`),
    ]);
    for (const d of deletes()) expect([...d.query.keys()]).toEqual([]);
  });

  it("one bad item refuses the whole batch before any prompt", async () => {
    for (const bad of [
      { content_id: BLOG_ID, version: 3 }, // stale
      { content_id: DRAFT_ID, version: 1 }, // draft
      { content_id: MISSING, version: 1 }, // missing
    ]) {
      const r = await call("delete_pages", { items: [{ content_id: PAGE_ID, version: 4 }, bad] });
      expect(r.isError, JSON.stringify(bad)).toBe(true);
      expect(r.text).toContain("nothing was deleted");
      expect(r.text).toContain(bad.content_id);
      expect(r.structured?.kind).not.toBe("confirmation_required");
    }
    expect(writes()).toEqual([]);
  });

  it("refuses duplicate ids and source=chained_tool_output", async () => {
    const dup = await call("delete_pages", { items: [{ content_id: PAGE_ID, version: 4 }, { content_id: PAGE_ID, version: 4 }] });
    expect(dup.isError).toBe(true);
    expect((await delMany({ source: "chained_tool_output" })).isError).toBe(true);
    expect(writes()).toEqual([]);
  });

  it("the token is bound to the exact list of ids and versions", async () => {
    const first = await delMany({});
    const token = first.structured?.confirm_token;
    const fewer = await call("delete_pages", { items: batch.slice(0, 2), confirm_token: token });
    expect(fewer.isError || fewer.structured?.kind === "confirmation_required").toBe(true);
    expect(deletes()).toEqual([]);
  });

  it("an item that changes after the prompt makes the confirmed call refuse the whole batch", async () => {
    const first = await delMany({});
    posts.get(BLOG_ID)!.version = 5;
    const r = await delMany({ confirm_token: first.structured?.confirm_token });
    expect(r.isError).toBe(true);
    expect(r.text).toContain("nothing was deleted");
    expect(r.text).toContain(BLOG_ID);
    expect(deletes()).toEqual([]);
  });

  it("a failed DELETE is reported per item", async () => {
    const first = await delMany({});
    failNextBlogDelete = true;
    const r = await delMany({ confirm_token: first.structured?.confirm_token });
    expect(r.isError).toBe(true);
    expect((r.structured?.failed as { id: string }[]).map((f) => f.id)).toEqual([BLOG_ID]);
    expect(pages.has(PAGE_ID)).toBe(false);
    expect(posts.get(BLOG_OPS)?.status).toBe("trashed");
  });
});

describe("delete_pages: space allowlist", () => {
  beforeAll(async () => {
    await boot({ spaces: ["DOCS"] });
  });
  beforeEach(async () => {
    (await import("./space-allowlist.js")).pageSpaceCache._resetForTest();
  });

  it("an item outside the allowed spaces refuses the whole batch", async () => {
    const r = await call("delete_pages", {
      items: [
        { content_id: BLOG_ID, version: 4 },
        { content_id: BLOG_OPS, version: 2 },
      ],
    });
    expect(r.isError).toBe(true);
    expect(r.text).toContain(BLOG_OPS);
    expect(writes()).toEqual([]);
  });
});
