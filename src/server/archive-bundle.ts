/**
 * archive_and_delete: the archive bundle.
 *
 * A bundle is a folder `<output_dir>/<slug>/` holding:
 *
 *   storage.xhtml   the body in Confluence storage format, byte for byte as
 *                   read. The canonical, lossless copy: enough, with the
 *                   attachments, to re-create the content through the API.
 *   post.md         a readable, lossy Markdown view; macros that cannot be
 *                   converted are left as visible placeholders.
 *   comments.md     footer and inline comments with author id, date, status
 *                   and, for inline comments, the highlighted passage.
 *   attachments/    the current version of every attachment.
 *   metadata.json   what the content was, what the bundle leaves out, and a
 *                   SHA-256 for every other file in the bundle.
 *
 * The pure functions here build the bundle's contents and check them; the
 * fs functions at the bottom write and verify a folder. Confluence reads
 * stay in the handler, which passes plain data in.
 */

import { createHash } from "node:crypto";
import { lstat, mkdir, readFile, readdir, rename } from "node:fs/promises";
import { join } from "node:path";
import { safeWriteFile } from "../shared/safe-fs.js";
import { isValidAttachmentFilename } from "./converter/filename-validator.js";

export const BUNDLE_FORMAT = "epimethian-archive/1";

/** What a bundle deliberately does not hold, recorded so a restore does not over-promise. */
export const NOT_INCLUDED: readonly string[] = [
  "attachment version history (only the current version of each attachment is archived)",
  "page or blog post version history (only the current version is archived)",
  "likes, watchers and view counts",
  "page restrictions and permissions",
  "the content of other pages pulled in by include or excerpt-include macros (listed in included_content; the bundle depends on them still existing)",
];

// ---------------------------------------------------------------------------
// Pure core
// ---------------------------------------------------------------------------

const SLUG_MAX = 60;

/**
 * Folder name for a bundle. The title is tenant-authored, so the result keeps
 * only [a-z0-9-] (after Unicode NFKC normalisation and lower-casing), never
 * starts with a dot or a dash, is length-capped, and always ends with the
 * numeric content id so two items with the same title cannot collide.
 */
export function bundleSlug(title: string, id: string): string {
  if (!/^\d{1,20}$/.test(id)) throw new Error("Invalid content id: expected digits only.");
  const base = title
    .normalize("NFKC")
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, "-")
    .replace(/^-+|-+$/g, "")
    .slice(0, SLUG_MAX)
    .replace(/-+$/g, "");
  return `${base || "content"}-${id}`;
}

/** HTML void elements: legal without a closing tag even in XHTML-ish input. */
const VOID = new Set([
  "area", "base", "br", "col", "embed", "hr", "img", "input",
  "link", "meta", "param", "source", "track", "wbr",
]);

const TOKEN =
  /<!\[CDATA\[[\s\S]*?\]\]>|<!--[\s\S]*?-->|<(\/?)([A-Za-z][\w:.-]*)((?:\s+[^\s=/>]+(?:\s*=\s*(?:"[^"]*"|'[^']*'|[^\s>"']+))?)*)\s*(\/?)>/g;

/**
 * Whether storage XHTML is non-empty and its tags balance: every opened
 * element is closed in order, no stray closing tag, no unterminated CDATA
 * section or comment, and no `<` that does not start a well-formed tag
 * (outside CDATA and comments). Stricter than an HTML parser, which repairs
 * what it is given.
 */
export function isWellFormedStorage(xhtml: string): boolean {
  if (xhtml.trim().length === 0) return false;
  const stack: string[] = [];
  let last = 0;
  TOKEN.lastIndex = 0;
  for (let m = TOKEN.exec(xhtml); m !== null; m = TOKEN.exec(xhtml)) {
    if (xhtml.slice(last, m.index).includes("<")) return false;
    last = TOKEN.lastIndex;
    const [whole, closing, rawName, , selfClosing] = m;
    if (whole.startsWith("<!")) continue;
    const name = rawName.toLowerCase();
    if (closing) {
      if (selfClosing) return false;
      if (stack.pop() !== name) return false;
    } else if (!selfClosing && !VOID.has(name)) {
      stack.push(name);
    }
  }
  if (xhtml.slice(last).includes("<")) return false;
  return stack.length === 0;
}

export interface IncludedContent {
  readonly macro: string;
  readonly space_key?: string;
  readonly title?: string;
  readonly content_id?: string;
}

const INCLUDE_MACRO =
  /<ac:structured-macro\b[^>]*\bac:name="(include|excerpt-include)"[^>]*>([\s\S]*?)<\/ac:structured-macro>/g;

/** The other pages that include / excerpt-include macros pull in. */
export function findIncludedContent(storage: string): IncludedContent[] {
  const out: IncludedContent[] = [];
  INCLUDE_MACRO.lastIndex = 0;
  for (let m = INCLUDE_MACRO.exec(storage); m !== null; m = INCLUDE_MACRO.exec(storage)) {
    const inner = m[2];
    const attr = (name: string) =>
      new RegExp(`<ri:(?:page|blog-post)\\b[^>]*\\b${name}="([^"]*)"`).exec(inner)?.[1];
    const title = attr("ri:content-title");
    const space = attr("ri:space-key");
    const id = attr("ri:content-id");
    out.push({
      macro: m[1],
      ...(space !== undefined ? { space_key: decodeEntities(space) } : {}),
      ...(title !== undefined ? { title: decodeEntities(title) } : {}),
      ...(id !== undefined ? { content_id: id } : {}),
    });
  }
  return out;
}

function decodeEntities(s: string): string {
  return s
    .replace(/&quot;/g, '"')
    .replace(/&apos;|&#39;/g, "'")
    .replace(/&lt;/g, "<")
    .replace(/&gt;/g, ">")
    .replace(/&nbsp;/g, " ")
    .replace(/&amp;/g, "&");
}

/** Remove tags until none is left: one pass can join the rest into a new tag. */
function stripTags(s: string): string {
  let previous: string;
  let current = s;
  do {
    previous = current;
    current = current.replace(/<[^>]*>/g, "");
  } while (current !== previous);
  return current;
}

/** Plain text of an inline-comment marker's passage, keyed by marker ref. */
export function inlineMarkerText(storage: string): Map<string, string> {
  const out = new Map<string, string>();
  const re = /<ac:inline-comment-marker\b[^>]*\bac:ref="([^"]+)"[^>]*>([\s\S]*?)<\/ac:inline-comment-marker>/g;
  for (let m = re.exec(storage); m !== null; m = re.exec(storage)) {
    const text = decodeEntities(stripTags(m[2])).replace(/\s+/g, " ").trim();
    out.set(m[1], (out.get(m[1]) ? `${out.get(m[1])} ` : "") + text);
  }
  return out;
}

export interface ArchivedComment {
  readonly id: string;
  readonly author_id?: string;
  readonly created_at?: string;
  readonly status?: string;
  readonly resolution?: string;
  /** Inline comments: the highlighted passage, when it could be found. */
  readonly anchor_text?: string;
  /** Readable rendering of the comment body (lossy). */
  readonly body_markdown: string;
  readonly replies: readonly ArchivedComment[];
}

function commentBlock(c: ArchivedComment, level: number): string {
  const head = "#".repeat(level);
  const facts = [
    `comment ${c.id}`,
    c.author_id ? `author ${c.author_id}` : undefined,
    c.created_at,
    c.resolution ? `resolution: ${c.resolution}` : undefined,
  ].filter(Boolean);
  const lines = [`${head} ${facts.join(" · ")}`, ""];
  if (c.anchor_text !== undefined) {
    lines.push(`> Highlighted passage: ${c.anchor_text || "(empty)"}`, "");
  }
  lines.push(c.body_markdown.trim() || "(empty comment)", "");
  for (const r of c.replies) lines.push(commentBlock(r, Math.min(level + 1, 6)));
  return lines.join("\n");
}

/** comments.md: footer comments, then inline comments, each with replies. */
export function renderCommentsMarkdown(
  title: string,
  footer: readonly ArchivedComment[],
  inline: readonly ArchivedComment[]
): string {
  const parts = [`# Comments: ${title}`, ""];
  parts.push("## Footer comments", "");
  parts.push(footer.length === 0 ? "(none)\n" : footer.map((c) => commentBlock(c, 3)).join("\n"));
  parts.push("## Inline comments", "");
  parts.push(inline.length === 0 ? "(none)\n" : inline.map((c) => commentBlock(c, 3)).join("\n"));
  return parts.join("\n");
}

export function countComments(list: readonly ArchivedComment[]): number {
  return list.reduce((n, c) => n + 1 + countComments(c.replies), 0);
}

export const sha256 = (data: Uint8Array | string): string =>
  createHash("sha256").update(data).digest("hex");

/**
 * Where an attachment is stored inside `attachments/`: its own filename when
 * that is safe to write and not already taken (case-insensitively, for
 * case-insensitive file systems), otherwise `<attachment id>.bin`. The
 * original title is always recorded in metadata.json.
 */
export function attachmentFileNames(
  attachments: readonly { id: string; title: string }[]
): string[] {
  const taken = new Set<string>();
  return attachments.map((a) => {
    const own = a.title.normalize("NFC");
    const name =
      isValidAttachmentFilename(own) && own !== "." && own !== ".." && !taken.has(own.toLowerCase())
        ? own
        : `${a.id.replace(/[^A-Za-z0-9]/g, "")}.bin`;
    taken.add(name.toLowerCase());
    return name;
  });
}

// ---------------------------------------------------------------------------
// Bundle description
// ---------------------------------------------------------------------------

export interface BundleAttachment {
  readonly id: string;
  readonly title: string;
  readonly file: string;
  readonly media_type?: string;
  readonly size?: number;
  readonly version?: number;
}

export interface BundleFileEntry {
  readonly path: string;
  readonly sha256: string;
  readonly bytes: number;
}

export interface BundleMetadata {
  readonly format: typeof BUNDLE_FORMAT;
  readonly id: string;
  readonly type: "page" | "blogpost";
  readonly title: string;
  readonly status: string;
  readonly space: { readonly id?: string; readonly key?: string };
  readonly parent_id?: string;
  readonly author_id?: string;
  readonly created_at?: string;
  readonly updated_at?: string;
  readonly updated_by?: string;
  readonly version: number;
  readonly labels: readonly string[];
  readonly source_url?: string;
  readonly archived_at: string;
  readonly attachments: readonly BundleAttachment[];
  readonly comments: { readonly footer: number; readonly inline: number };
  readonly included_content: readonly IncludedContent[];
  readonly not_included: readonly string[];
  /** Every file in the bundle except metadata.json itself. */
  readonly files: readonly BundleFileEntry[];
}

/** Everything the handler gathered, minus attachment bytes. */
export interface BundleInput {
  readonly id: string;
  readonly type: "page" | "blogpost";
  readonly title: string;
  readonly status: string;
  readonly spaceId?: string;
  readonly spaceKey?: string;
  readonly parentId?: string;
  readonly authorId?: string;
  readonly createdAt?: string;
  readonly updatedAt?: string;
  readonly updatedBy?: string;
  readonly version: number;
  readonly labels: readonly string[];
  readonly sourceUrl?: string;
  readonly archivedAt: string;
  readonly storage: string;
  readonly markdown: string;
  readonly footer: readonly ArchivedComment[];
  readonly inline: readonly ArchivedComment[];
  readonly attachments: readonly { id: string; title: string; mediaType?: string; size?: number; version?: number }[];
}

// ---------------------------------------------------------------------------
// Imperative shell: write and verify a bundle folder
// ---------------------------------------------------------------------------

async function exists(path: string): Promise<boolean> {
  try {
    await lstat(path);
    return true;
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code === "ENOENT") return false;
    throw err;
  }
}

export class BundleError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "BundleError";
  }
}

/**
 * Write a bundle into `dir`, which must not exist yet (created here, 0o700).
 * Attachment bytes are fetched one at a time through `fetchAttachment` and
 * written straight away. Every file is created with O_EXCL | O_NOFOLLOW.
 * Returns the metadata written to metadata.json.
 */
export async function writeBundle(
  dir: string,
  input: BundleInput,
  fetchAttachment: (id: string) => Promise<Uint8Array>
): Promise<BundleMetadata> {
  if (await exists(dir)) throw new BundleError(`Refusing to write into ${dir}: it already exists.`);
  await mkdir(dir, { mode: 0o700 });
  await mkdir(join(dir, "attachments"), { mode: 0o700 });

  const files: BundleFileEntry[] = [];
  const put = async (path: string, data: Uint8Array) => {
    await safeWriteFile(join(dir, path), data);
    files.push({ path, sha256: sha256(data), bytes: data.byteLength });
  };
  const text = (s: string) => new TextEncoder().encode(s);

  await put("storage.xhtml", text(input.storage));
  await put("post.md", text(input.markdown));
  await put("comments.md", text(renderCommentsMarkdown(input.title, input.footer, input.inline)));

  const names = attachmentFileNames(input.attachments);
  const attachments: BundleAttachment[] = [];
  for (const [i, a] of input.attachments.entries()) {
    const file = `attachments/${names[i]}`;
    await put(file, await fetchAttachment(a.id));
    attachments.push({
      id: a.id,
      title: a.title,
      file,
      ...(a.mediaType !== undefined ? { media_type: a.mediaType } : {}),
      ...(a.size !== undefined ? { size: a.size } : {}),
      ...(a.version !== undefined ? { version: a.version } : {}),
    });
  }

  const metadata: BundleMetadata = {
    format: BUNDLE_FORMAT,
    id: input.id,
    type: input.type,
    title: input.title,
    status: input.status,
    space: {
      ...(input.spaceId !== undefined ? { id: input.spaceId } : {}),
      ...(input.spaceKey !== undefined ? { key: input.spaceKey } : {}),
    },
    ...(input.parentId ? { parent_id: input.parentId } : {}),
    ...(input.authorId !== undefined ? { author_id: input.authorId } : {}),
    ...(input.createdAt !== undefined ? { created_at: input.createdAt } : {}),
    ...(input.updatedAt !== undefined ? { updated_at: input.updatedAt } : {}),
    ...(input.updatedBy !== undefined ? { updated_by: input.updatedBy } : {}),
    version: input.version,
    labels: input.labels,
    ...(input.sourceUrl !== undefined ? { source_url: input.sourceUrl } : {}),
    archived_at: input.archivedAt,
    attachments,
    comments: { footer: countComments(input.footer), inline: countComments(input.inline) },
    included_content: findIncludedContent(input.storage),
    not_included: NOT_INCLUDED,
    files,
  };
  await safeWriteFile(join(dir, "metadata.json"), text(JSON.stringify(metadata, null, 2) + "\n"));
  return metadata;
}

export interface VerifiedBundle {
  readonly metadataSha256: string;
  /** Files including metadata.json. */
  readonly fileCount: number;
}

/**
 * Re-read a bundle from disk and check it before anything is deleted:
 * metadata.json parses and names this content and version; every listed file
 * exists with the recorded size and SHA-256; no unlisted file is present;
 * storage.xhtml is non-empty, well-formed and equal to what was read from
 * Confluence; the attachment count equals `expectedAttachments` (what the
 * API reported). Throws BundleError naming the first failure.
 */
export async function verifyBundle(
  dir: string,
  expect: { id: string; version: number; storage: string; expectedAttachments: number }
): Promise<VerifiedBundle> {
  const metaBytes = await readFile(join(dir, "metadata.json"));
  let meta: BundleMetadata;
  try {
    meta = JSON.parse(metaBytes.toString("utf8")) as BundleMetadata;
  } catch {
    throw new BundleError("metadata.json does not parse.");
  }
  if (meta.format !== BUNDLE_FORMAT || meta.id !== expect.id || meta.version !== expect.version) {
    throw new BundleError("metadata.json does not describe this content and version.");
  }
  if (!Array.isArray(meta.files) || !Array.isArray(meta.attachments)) {
    throw new BundleError("metadata.json lacks its file or attachment list.");
  }
  for (const f of meta.files) {
    let data: Buffer;
    try {
      data = await readFile(join(dir, f.path));
    } catch {
      throw new BundleError(`${f.path} is missing.`);
    }
    if (data.byteLength !== f.bytes || sha256(data) !== f.sha256) {
      throw new BundleError(`${f.path} does not match its checksum in metadata.json.`);
    }
  }
  const onDisk = [
    ...(await readdir(dir)).filter((n) => n !== "attachments"),
    ...(await readdir(join(dir, "attachments"))).map((n) => `attachments/${n}`),
  ].sort();
  const listed = [...meta.files.map((f) => f.path), "metadata.json"].sort();
  if (JSON.stringify(onDisk) !== JSON.stringify(listed)) {
    throw new BundleError("The bundle folder holds files that metadata.json does not list, or lacks some it does.");
  }
  const storage = (await readFile(join(dir, "storage.xhtml"))).toString("utf8");
  if (storage !== expect.storage) throw new BundleError("storage.xhtml differs from the content read.");
  if (!isWellFormedStorage(storage)) {
    throw new BundleError("storage.xhtml is empty or not well-formed.");
  }
  if (meta.attachments.length !== expect.expectedAttachments) {
    throw new BundleError(
      `The bundle holds ${meta.attachments.length} attachments; Confluence reports ${expect.expectedAttachments}.`
    );
  }
  return { metadataSha256: sha256(metaBytes), fileCount: listed.length };
}

/** Move a verified bundle into place. Refuses if the target appeared meanwhile. */
export async function publishBundle(partialDir: string, finalDir: string): Promise<void> {
  if (await exists(finalDir)) throw new BundleError(`Refusing to replace ${finalDir}: it already exists.`);
  await rename(partialDir, finalDir);
}

export { exists as pathExists };
