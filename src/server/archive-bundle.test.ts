import { mkdtemp, readFile, rm, writeFile, readdir } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import fc from "fast-check";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import {
  attachmentFileNames,
  bundleSlug,
  BundleError,
  findIncludedContent,
  inlineMarkerText,
  isWellFormedStorage,
  publishBundle,
  renderCommentsMarkdown,
  sha256,
  verifyBundle,
  writeBundle,
  NOT_INCLUDED,
  type BundleInput,
} from "./archive-bundle.js";

describe("bundleSlug", () => {
  it("keeps only [a-z0-9-], never starts with a dot or dash, caps the title part, ends with the id", () => {
    fc.assert(
      fc.property(fc.string({ maxLength: 300 }), fc.stringMatching(/^\d{1,20}$/), (title, id) => {
        const slug = bundleSlug(title, id);
        expect(slug).toMatch(/^[a-z0-9][a-z0-9-]*$/);
        expect(slug.endsWith(`-${id}`)).toBe(true);
        expect(slug.length).toBeLessThanOrEqual(60 + 1 + id.length);
        expect(slug).not.toContain("..");
        expect(slug).not.toContain("/");
      })
    );
  });

  it("neutralises path tricks in the title", () => {
    expect(bundleSlug("../../etc/passwd", "123456")).toBe("etc-passwd-123456");
    expect(bundleSlug(".hidden", "1")).toBe("hidden-1");
    expect(bundleSlug("", "1")).toBe("content-1");
    expect(bundleSlug("Ｒｅｌｅａｓｅ Notes", "7")).toBe("release-notes-7");
  });

  it("refuses a non-numeric id", () => {
    expect(() => bundleSlug("x", "../1")).toThrow(/digits only/);
  });
});

describe("isWellFormedStorage", () => {
  const tag = fc.constantFrom("p", "ac:structured-macro", "ri:page", "strong", "ac:rich-text-body", "table", "td");
  type Tree = { name: string; kids: Tree[] } | string;
  const tree: fc.Arbitrary<Tree[]> = fc.letrec((tie) => ({
    node: fc.oneof(
      { depthSize: "small" },
      fc.constantFrom("text", "a &amp; b", "<![CDATA[if (a < b) {}]]>", "<br/>", "<!-- c -->"),
      fc.record({ name: tag, kids: tie("nodes") as fc.Arbitrary<Tree[]> })
    ),
    nodes: fc.array(tie("node"), { maxLength: 4 }),
  })).nodes as fc.Arbitrary<Tree[]>;
  const render = (ts: Tree[]): string =>
    ts.map((t) => (typeof t === "string" ? t : `<${t.name} a="1">${render(t.kids)}</${t.name}>`)).join("");

  it("accepts any balanced tree", () => {
    fc.assert(
      fc.property(tree, (ts) => {
        const s = render(ts);
        fc.pre(s.trim().length > 0);
        expect(isWellFormedStorage(s)).toBe(true);
      })
    );
  });

  it("rejects a balanced tree with one closing tag removed", () => {
    fc.assert(
      fc.property(tree, (ts) => {
        const s = render(ts);
        const closers = [...s.matchAll(/<\/[^>]+>/g)];
        fc.pre(closers.length > 0);
        const victim = closers[closers.length - 1];
        const broken = s.slice(0, victim.index) + s.slice(victim.index! + victim[0].length);
        expect(isWellFormedStorage(broken)).toBe(false);
      })
    );
  });

  it("rejects empty, stray closers, unterminated CDATA and bare <", () => {
    expect(isWellFormedStorage("")).toBe(false);
    expect(isWellFormedStorage("   ")).toBe(false);
    expect(isWellFormedStorage("<p>a</div>")).toBe(false);
    expect(isWellFormedStorage("<p>a</p></p>")).toBe(false);
    expect(isWellFormedStorage("<p><![CDATA[x</p>")).toBe(false);
    expect(isWellFormedStorage("<p>a < b</p>")).toBe(false);
    expect(isWellFormedStorage("plain text")).toBe(true);
    expect(isWellFormedStorage('<ac:image><ri:attachment ri:filename="a>b.png" /></ac:image>')).toBe(true);
  });
});

describe("findIncludedContent and inlineMarkerText", () => {
  it("lists include and excerpt-include targets", () => {
    const s =
      `<ac:structured-macro ac:name="include" ac:schema-version="1"><ac:parameter ac:name=""><ac:link><ri:page ri:space-key="DOCS" ri:content-title="Shared &amp; common" /></ac:link></ac:parameter></ac:structured-macro>` +
      `<ac:structured-macro ac:name="excerpt-include"><ac:parameter ac:name=""><ac:link><ri:page ri:content-title="Intro" /></ac:link></ac:parameter></ac:structured-macro>` +
      `<ac:structured-macro ac:name="info"><ac:rich-text-body><p>x</p></ac:rich-text-body></ac:structured-macro>`;
    expect(findIncludedContent(s)).toEqual([
      { macro: "include", space_key: "DOCS", title: "Shared & common" },
      { macro: "excerpt-include", title: "Intro" },
    ]);
  });

  it("maps marker refs to their highlighted text", () => {
    const s = `<p>Before <ac:inline-comment-marker ac:ref="r1">the <strong>key</strong> part</ac:inline-comment-marker> after</p>`;
    expect(inlineMarkerText(s).get("r1")).toBe("the key part");
  });
});

describe("renderCommentsMarkdown", () => {
  it("keeps author, date, resolution, the highlighted passage and replies", () => {
    const md = renderCommentsMarkdown(
      "T",
      [{ id: "1", author_id: "acc-1", created_at: "2026-01-01T00:00:00Z", body_markdown: "Top", replies: [{ id: "2", body_markdown: "Reply", replies: [] }] }],
      [{ id: "3", resolution: "resolved", anchor_text: "the key part", body_markdown: "Inline", replies: [] }]
    );
    expect(md).toContain("### comment 1 · author acc-1 · 2026-01-01T00:00:00Z");
    expect(md).toContain("#### comment 2");
    expect(md).toContain("> Highlighted passage: the key part");
    expect(md).toContain("resolution: resolved");
  });
});

describe("attachmentFileNames", () => {
  it("keeps safe unique names and falls back to the id otherwise", () => {
    expect(
      attachmentFileNames([
        { id: "att1", title: "diagram.drawio" },
        { id: "att2", title: "../evil" },
        { id: "att3", title: ".env" },
        { id: "att4", title: "Diagram.drawio" },
      ])
    ).toEqual(["diagram.drawio", "att2.bin", "att3.bin", "att4.bin"]);
  });
});

describe("writeBundle / verifyBundle / publishBundle", () => {
  let root: string;
  beforeEach(async () => {
    root = await mkdtemp(join(tmpdir(), "bundle-test-"));
  });
  afterEach(async () => {
    await rm(root, { recursive: true, force: true });
  });

  const storage = `<p>Hello <ac:inline-comment-marker ac:ref="r1">world</ac:inline-comment-marker></p>`;
  const input: BundleInput = {
    id: "123456",
    type: "blogpost",
    title: "Hello",
    status: "current",
    spaceKey: "DOCS",
    version: 3,
    labels: ["x"],
    archivedAt: "2026-12-01T00:00:00.000Z",
    storage,
    markdown: "Hello world",
    footer: [],
    inline: [],
    attachments: [{ id: "att1", title: "a.png", mediaType: "image/png", size: 3 }],
  };
  const bytes = new Uint8Array([1, 2, 3]);
  const expectArgs = { id: "123456", version: 3, storage, expectedAttachments: 1 };

  it("writes every file, records its checksum and verifies", async () => {
    const dir = join(root, "b.partial");
    const meta = await writeBundle(dir, input, async () => bytes);
    expect(meta.files.map((f) => f.path).sort()).toEqual(
      ["attachments/a.png", "comments.md", "post.md", "storage.xhtml"].sort()
    );
    expect(meta.files.find((f) => f.path === "attachments/a.png")?.sha256).toBe(sha256(bytes));
    expect(meta.not_included).toEqual(NOT_INCLUDED);
    expect(await readFile(join(dir, "storage.xhtml"), "utf8")).toBe(storage);
    const v = await verifyBundle(dir, expectArgs);
    expect(v.fileCount).toBe(5);
    await publishBundle(dir, join(root, "b"));
    expect(await readdir(root)).toEqual(["b"]);
  });

  it("refuses to write into an existing folder", async () => {
    const dir = join(root, "b");
    await writeBundle(dir, input, async () => bytes);
    await expect(writeBundle(dir, input, async () => bytes)).rejects.toThrow(BundleError);
  });

  it("fails verification when a file changes", async () => {
    const dir = join(root, "b");
    await writeBundle(dir, input, async () => bytes);
    await writeFile(join(dir, "post.md"), "tampered");
    await expect(verifyBundle(dir, expectArgs)).rejects.toThrow(/post\.md does not match/);
  });

  it("fails verification when an unlisted file is present", async () => {
    const dir = join(root, "b");
    await writeBundle(dir, input, async () => bytes);
    await writeFile(join(dir, "attachments", "extra"), "x");
    await expect(verifyBundle(dir, expectArgs)).rejects.toThrow(/does not list/);
  });

  it("fails verification when the attachment count differs from what the API reported", async () => {
    const dir = join(root, "b");
    await writeBundle(dir, input, async () => bytes);
    await expect(verifyBundle(dir, { ...expectArgs, expectedAttachments: 2 })).rejects.toThrow(/Confluence reports 2/);
  });

  it("fails verification for another version or different storage", async () => {
    const dir = join(root, "b");
    await writeBundle(dir, input, async () => bytes);
    await expect(verifyBundle(dir, { ...expectArgs, version: 4 })).rejects.toThrow(BundleError);
    await expect(verifyBundle(dir, { ...expectArgs, storage: "<p>other</p>" })).rejects.toThrow(/differs/);
  });

  it("publishBundle refuses to replace an existing folder", async () => {
    const dir = join(root, "b.partial");
    await writeBundle(dir, input, async () => bytes);
    await writeBundle(join(root, "b"), input, async () => bytes);
    await expect(publishBundle(dir, join(root, "b"))).rejects.toThrow(/already exists/);
  });
});
