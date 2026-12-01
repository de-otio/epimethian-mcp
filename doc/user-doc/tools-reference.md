# Tools Reference

The Epimethian MCP server provides **44 tools** for managing Confluence pages, blog posts, spaces, attachments, labels, diagrams, comments, content status badges, and version history. All tools return plain text output suitable for AI consumption.

_Last updated: 2026-10-15 — v7.4.1_

Every tool declares a title and the annotation hints `readOnlyHint`, `destructiveHint`, `idempotentHint` and `openWorldHint`. The hints are advisory; the server's own guards never depend on them. `update_page`, `update_blog_post`, `update_page_section`, `update_page_sections`, `add_drawio_diagram`, `update_drawio_diagram`, `revert_page`, `download_attachment`, `remove_label`, `set_page_status`, `remove_page_status` and `upgrade` declare `destructiveHint: true`. `delete_page`, `revert_page`, `delete_comment`, `authorise_destructive_writes` and `upgrade` also set `_meta["anthropic/requiresUserInteraction"]`, so Claude Code asks for approval on every call.

**Untrusted-content fence.** Text read from Confluence (page bodies, titles, search results, comments) is wrapped in a fence the agent must not treat as instructions. Within the fence, text is Unicode-normalised (NFKC) and zero-width, bidirectional and control characters are removed.

**Gateway mode.** A profile set up with a scoped API token (see [Installation](installation.md#gateway-mode-scoped-api-tokens)) registers 30 of the 44 tools (14 with the read-only posture). `search_pages`, `resolve_page_link`, `get_recent_changes`, `lookup_user`, `add_attachment`, `add_drawio_diagram`, `update_drawio_diagram`, `download_attachment`, `add_label`, `remove_label`, `get_page_status`, `set_page_status`, `remove_page_status` and `archive_and_delete` need the v1 API and are not registered; the server's instructions name them. The attribution label and the AI-edited badge are skipped without a warning.

**Network behaviour.** Requests time out (30 s reads, 60 s writes, 120 s transfers; scaled by `EPIMETHIAN_HTTP_TIMEOUT_MS`, clamped to 5-300 s for reads). `GET` and `HEAD` are retried up to 3 attempts on 429 and 503, honouring `Retry-After` up to 60 s. At most 6 requests run at once. A write that times out or fails after being sent has an unknown outcome, and further `version: "current"` writes to that page are refused until you read it again.

---

## Spaces

### `get_spaces`

Lists available Confluence spaces. Use this tool to discover space keys before using other tools.

| Name | Type | Required | Description |
|------|------|----------|-------------|
| `limit` | number | No | Maximum number of spaces to return (default: 25) |
| `type` | string | No | Filter by type: `global` or `personal` |

---

## Pages

### `create_page`

Creates a new page in a Confluence space. Accepts either GFM markdown or Confluence storage format (XHTML); markdown is auto-detected and converted. Do not mix the two — a body containing both `<ac:…/>` storage tags and markdown structural patterns is rejected with `MIXED_INPUT_DETECTED`.

In spaces with auto-numbering, the page version may advance silently after creation while post-processing renders the TOC and number prefixes. Use `wait_for_post_processing: true` when the next operation will be an update on the new page.

| Name | Type | Required | Description |
|------|------|----------|-------------|
| `title` | string | Yes | Page title |
| `space_key` | string | Yes | Space key (e.g., `DEV`) |
| `body` | string | Yes | Page content — GFM markdown or Confluence storage format |
| `parent_id` | string | No | ID of the parent page |
| `allow_raw_html` | boolean | No | Allow raw HTML passthrough inside markdown bodies (default: false) |
| `confluence_base_url` | string (URL) | No | Override the Confluence base URL used by the link rewriter |
| `wait_for_post_processing` | boolean | No | When true, polls the page version every 250 ms up to 3 s and returns once two consecutive reads agree (default: false). Recommended when the next operation will be an `update_page` on the new page. |

---

### `get_page`

Reads a page or a blog post by its numeric ID. For large pages, use `headings_only` to get the page outline first, then use `section` to read a specific section, or `max_length` to limit the response size.

In Confluence spaces with heading auto-numbering enabled, stored heading text contains the prefix (e.g., `1.2. Section`); the section matcher accepts either the prefixed or plain form. `headings_only` output decodes HTML entities (`&uuml;` → `ü`, etc.).

| Name | Type | Required | Description |
|------|------|----------|-------------|
| `page_id` | string | Yes | Numeric ID of a page or blog post. A non-numeric value is rejected. |
| `include_body` | boolean | No | Whether to include page content (default: true) |
| `headings_only` | boolean | No | Return only the heading outline (default: false). Takes precedence over all other body options. HTML entities in headings are decoded. |
| `section` | string | No | Return only the content under this heading (case-insensitive). Use `headings_only` first to see available sections. Accepts both prefixed and plain forms in auto-numbered spaces. |
| `max_length` | number | No | Truncate the page body after this many characters. Defaults to 50,000 when omitted. Pass `0` for no limit. |
| `format` | string | No | `"storage"` (default) or `"markdown"`. Markdown is a read-only rendering — macros and rich elements are summarised, not preserved. |

Every body path (full storage, `section`, markdown, truncated) is returned inside the untrusted-content fence, with the field named `body`, `section` or `markdown`. With `format: "markdown"` and `section`, placeholder ids (`[[epi:T0001]]`) are numbered from the section body, with the heading rendered separately, so they match the ids `update_page_section` and `find_replace` use.

Returns title, ID, space, version, URL, and optionally the page content. Page bodies are cached in memory — repeated reads of the same page version avoid redundant API calls.

**Blog posts.** You do not say which type the ID is. The tool tries it as a page first and, only if Confluence answers 404, as a blog post. A page read costs the same as before; a blog post read costs one extra request, and blog posts are not cached. Blog post output has a `Type: blog post` line after `ID:`; page output is unchanged. `headings_only`, `section` and `format: "markdown"` work on blog posts. For a blog URL such as `/wiki/spaces/<KEY>/blog/<yyyy>/<mm>/<dd>/<id>/<slug>`, pass `<id>`.

The tools that rewrite a page body accept pages only: `update_page`, `update_page_section`, `update_page_sections`, `prepend_to_page`, `append_to_page`, `revert_page`, `add_drawio_diagram`, `update_drawio_diagram` and `delete_page`. Given a blog post ID, they refuse with an error that names it as a blog post, and nothing is written. To write a blog post, use `create_blog_post` and `update_blog_post` (see [Blog posts](#blog-posts)). `get_page_by_title`, `get_page_version` and `diff_page_versions` do not support blog posts.

`get_labels`, `get_page_status`, `get_attachments` and `get_page_versions` also work with a blog post ID. The label, status and attachment tools and `create_comment` change a blog post as they change a page, with or without a `spaces` allowlist: the allowlist judges a blog post by the space it is in, exactly as it judges a page. The label, status and attachment tools also work on a draft; Confluence takes no comments on a draft.

---

### `get_page_by_title`

Looks up a page by its exact title within a space. Supports the same body-reading parameters as `get_page`. Use this when you know the page name but not its numeric ID.

| Name | Type | Required | Description |
|------|------|----------|-------------|
| `title` | string | Yes | Exact page title |
| `space_key` | string | Yes | Space key (e.g., `DEV`) |
| `include_body` | boolean | No | Whether to include page content (default: false) |
| `headings_only` | boolean | No | Return only the heading outline (default: false). Takes precedence over all other body options. HTML entities in headings are decoded. |
| `section` | string | No | Return only the content under this heading (case-insensitive). |
| `max_length` | number | No | Truncate the page body after this many characters. Defaults to 50,000 when omitted; `0` means no limit. |
| `format` | string | No | `"storage"` (default) or `"markdown"`. |

---

### `update_page`

Updates an existing page using optimistic concurrency control. Accepts GFM markdown or Confluence storage format; markdown is converted via the token-aware write path, which preserves existing macros and rich elements. Do not mix the two formats.

You must provide the `version` number from your most recent `get_page` call, or pass `"current"` to skip the read. If the page was modified by someone else since your read, the tool returns a 409 conflict error (including the current version) — re-read and retry. For narrow changes to a single section, prefer `update_page_section`.

| Name | Type | Required | Description |
|------|------|----------|-------------|
| `page_id` | string | Yes | Numeric page ID |
| `title` | string | Yes | Page title (use the title from `get_page` if unchanged) |
| `version` | number \| `"current"` | Yes | Version from your most recent `get_page` call. Pass `"current"` to skip the read and apply on top of the latest version. **Warning:** `"current"` bypasses optimistic concurrency and is not a conflict-resolution strategy. |
| `body` | string | No | New body content — GFM markdown or Confluence storage format. Omit to leave body unchanged. |
| `version_message` | string | No | Version comment visible in page history |
| `confirm_deletions` | boolean | No | Acknowledge that your markdown removes preserved macros or rich elements (default: false). Required when any preserved element would be deleted. |
| `replace_body` | boolean | No | Wholesale page rewrite that skips token preservation — all existing macros will be lost (default: false). |
| `confirm_shrinkage` | boolean | No | Acknowledge that the new body is >50% smaller than the existing body (default: false). |
| `confirm_structure_loss` | boolean | No | Acknowledge that heading count drops by >50% (default: false). |
| `allow_raw_html` | boolean | No | Allow raw HTML passthrough inside markdown bodies (default: false). |
| `confluence_base_url` | string (URL) | No | Override the Confluence base URL used by the link rewriter. |
| `source` | string | No | Provenance hint: `user_request`, `chained_tool_output`, `agent_decision`, or `elicitation_response`. Required when destructive flags are set. |

If the page's own prose contains literal `[[epi:Tnnnn]]` text, a markdown body write is refused (`PLACEHOLDER_LITERAL_IN_PAGE`), because the text cannot be told apart from a macro placeholder. Edit such pages with storage format.

**Note:** `replace_body` skips all safety nets. When delegating `update_page` to a subagent, ensure the agent includes the full existing body — `replace_body` replaces ALL content with only what you provide.

---

### `update_page_section`

Updates a single section of a page by heading name. Only the content under the specified heading is replaced; the rest of the page is untouched. Use `headings_only` on `get_page` first to find section names.

In auto-numbered spaces, `section` accepts both the prefixed form (`"1.2. Lesereihenfolge"`) and the plain form (`"Lesereihenfolge"`). If the plain form matches multiple headings, a structured ambiguity error is returned.

Exactly one of `body` or `find_replace` must be provided.

| Name | Type | Required | Description |
|------|------|----------|-------------|
| `page_id` | string | Yes | Numeric page ID |
| `section` | string | Yes | Heading text identifying the section to replace (case-insensitive). Accepts prefixed or plain forms in auto-numbered spaces. |
| `body` | string | No* | New content for this section — GFM markdown or Confluence storage format. The heading itself is preserved; only content under it is replaced. *Exactly one of `body` or `find_replace` must be provided.* |
| `find_replace` | array | No* | Alternative to `body`: array of `{find, replace}` pairs. Each pair is `{find, replace, replace_all?}`. `find` is a literal string (not a regex); substitutions cannot match inside macro attribute values or CDATA bodies. Pairs are applied in input order, each on the result of the previous one. See the rules below. *Exactly one of `body` or `find_replace` must be provided.* |
| `version` | number \| `"current"` | Yes | Version from your most recent `get_page` call. Pass `"current"` to skip the read. **Warning:** `"current"` bypasses optimistic concurrency. |
| `version_message` | string | No | Version comment visible in page history |
| `confirm_deletions` | boolean | No | Acknowledge that your markdown removes preserved macros, emoticons, or rich elements from this section (default: false). |
| `confirm_shrinkage` | boolean | No | Acknowledge a large body reduction (default: false). Measured against the **whole page**, not the isolated section — see note below. |
| `confirm_structure_loss` | boolean | No | Acknowledge a large drop in heading count, measured against the whole page (default: false). |

**`find_replace` rules.**

- **Exactly once.** Each `find` must match exactly once in the section. No match fails with `FIND_REPLACE_MATCH_FAILED`; several matches fail with `FIND_REPLACE_AMBIGUOUS`, which reports the count. Set `replace_all: true` on a pair to replace every occurrence. Overlapping occurrences are rejected even with `replace_all`.
- **Fence-view fallback.** If the exact bytes are not found, the match is retried against the text as a fenced read shows it, so text copied from a read (`…`, non-breaking spaces, `²`, zero-width characters) still matches. The result notes when this was used. The common prefix and suffix of `find` and `replace` keep their stored bytes.
- **Placeholders.** A `[[epi:Tnnnn]]` placeholder in `find` or `replace` refers to a macro in the section (ids as in a markdown section read). Duplicating a placeholder is rejected (`DUPLICATED_TOKEN`), an id the section does not have is rejected (`FORGED_TOKEN`), and dropping one is a deletion: it needs `confirm_deletions` (or the confirmation token flow).
- **Pinned version.** `version: "current"` is refused when any pair, or a body on `update_page`, `update_page_section` or an `update_page_sections` entry, contains a `[[epi:` placeholder (`PLACEHOLDER_NEEDS_PINNED_VERSION`), because ids are positional. Pass the version from your read.
- **Literal placeholder text.** If the page's own prose contains literal `[[epi:Tnnnn]]` text, the write is refused (`PLACEHOLDER_LITERAL_IN_PAGE`).

Confirmation tokens (`confirm_token`) for section writes are bound to the tool, page, section, the pairs or body and flags, the resulting storage hash, and the page version. A token issued for one call does not validate another.

> **Page-relative guards.** The shrinkage / structure / content-floor guards
> for a section edit are measured against the **whole page**, not the section
> fragment. A small change to a short section (e.g. removing one macro) is a
> small page-level change and will not trip the guards. `confirm_shrinkage` /
> `confirm_structure_loss` are only needed for a genuinely large *page-level*
> reduction.

**Example — `find_replace` mode:**

```json
{
  "page_id": "12345",
  "section": "1. Overview",
  "version": 7,
  "find_replace": [
    { "find": "**1. Overview**", "replace": "**[1. Overview](confluence://ENG/Overview)**" },
    { "find": "Draft", "replace": "Final", "replace_all": true }
  ]
}
```

---

### `update_page_sections`

Atomically updates multiple sections of a page in a single version bump. Either every section applies or none do — if any heading is missing, ambiguous, or duplicated in the input, the entire call is rejected and the page is left unchanged.

Sections are matched against the **original** page contents (not the cumulative-edited state), so sections in the input list cannot reference content introduced by an earlier section in the same call. The aggregate `confirm_deletions` gate fires **once** on the cross-section total — deletions cannot be bypassed by spreading them across sections.

In auto-numbered spaces, section names accept both prefixed and plain forms.

All sections are applied in memory and written with one request, producing one version. The content-safety guards (shrinkage, structure, empty body) also run on the merged page, so several sections that each stay under a threshold cannot together remove most of the page. Preserved elements that would be deleted are listed with section-qualified ids such as `Summary#T0001`.

| Name | Type | Required | Description |
|------|------|----------|-------------|
| `page_id` | string | Yes | Numeric page ID |
| `version` | number \| `"current"` | Yes | Version from your most recent `get_page` call. Pass `"current"` to skip the read. **Warning:** `"current"` bypasses optimistic concurrency, and is refused when a `find_replace` pair contains a `[[epi:` placeholder. |
| `version_message` | string | No | Version comment for the single resulting revision |
| `confirm_deletions` | boolean | No | Acknowledge that the aggregated set of sections removes preserved macros, emoticons, or rich elements (default: false). The gate fires once on the aggregate. |
| `confirm_shrinkage` | boolean | No | Acknowledge a large body reduction (default: false). Each section's guard is measured against the **whole page** (as for `update_page_section`). |
| `confirm_structure_loss` | boolean | No | Acknowledge a large drop in heading count, measured against the whole page (default: false). |
| `sections` | array | Yes | List of entries, each `{section, body}` or `{section, find_replace}` (exactly one of the two). `section` is the heading text (case-insensitive); `body` is GFM markdown or Confluence storage format; `find_replace` is an array of `{find, replace, replace_all?}` with the same rules as `update_page_section`. Placeholder ids are per section. Section names must be unique within the list. |
| `confirm_token` | string | No | Soft-confirmation token from a prior `SOFT_CONFIRMATION_REQUIRED` response. Single-use; bound to this exact change and page version. |
| `batch_token` | string | No | Token from `authorise_destructive_writes`. |

**Example:**

```json
{
  "page_id": "12345",
  "version": 3,
  "version_message": "Update summary and scope sections",
  "sections": [
    { "section": "Summary", "body": "<p>New summary text.</p>" },
    { "section": "Scope", "body": "<p>Updated scope.</p>" },
    { "section": "Status", "find_replace": [{ "find": "In review", "replace": "Approved" }] }
  ]
}
```

---

### `prepend_to_page`

Inserts content at the beginning of an existing Confluence page. The caller provides only the new content — the server fetches the existing body and handles concatenation. Safer than `update_page` with `replace_body` for additive operations. Content containing `[[epi:` is refused (`INVENTED_TOKEN`): placeholders only mean something in a read of the existing page.

| Name | Type | Required | Description |
|------|------|----------|-------------|
| `page_id` | string | Yes | Numeric page ID |
| `version` | number \| `"current"` | Yes | Version from your most recent `get_page` call. Pass `"current"` to skip the read. **Warning:** `"current"` bypasses optimistic concurrency. |
| `content` | string | Yes | Content to insert before the existing body — GFM markdown or Confluence storage format (auto-detected). |
| `separator` | string | No | Separator between new and existing content. Max 100 chars, no XML tags. Defaults to a blank line (markdown) or empty (storage). |
| `version_message` | string | No | Version comment visible in page history |
| `allow_raw_html` | boolean | No | Allow raw HTML inside markdown content (default: false). |
| `confluence_base_url` | string (URL) | No | Override the Confluence base URL used by the link rewriter. |

---

### `append_to_page`

Inserts content at the end of an existing Confluence page. The caller provides only the new content — the server fetches the existing body and handles concatenation. Safer than `update_page` with `replace_body` for additive operations. Content containing `[[epi:` is refused (`INVENTED_TOKEN`).

| Name | Type | Required | Description |
|------|------|----------|-------------|
| `page_id` | string | Yes | Numeric page ID |
| `version` | number \| `"current"` | Yes | Version from your most recent `get_page` call. Pass `"current"` to skip the read. **Warning:** `"current"` bypasses optimistic concurrency. |
| `content` | string | Yes | Content to insert after the existing body — GFM markdown or Confluence storage format (auto-detected). |
| `separator` | string | No | Separator between existing and new content. Max 100 chars, no XML tags. Defaults to a blank line (markdown) or empty (storage). |
| `version_message` | string | No | Version comment visible in page history |
| `allow_raw_html` | boolean | No | Allow raw HTML inside markdown content (default: false). |
| `confluence_base_url` | string (URL) | No | Override the Confluence base URL used by the link rewriter. |

---

### `delete_page`

Deletes a page by its numeric ID. Requires the current `version` from your most recent `get_page` call — delete is refused if the page has been modified since. Set `EPIMETHIAN_LEGACY_DELETE_WITHOUT_VERSION=true` to restore version-less behaviour for one release while migrating scripts.

Does **not** accept `version: "current"` — this tool uses optimistic locking as a guard against destroying someone else's work.

| Name | Type | Required | Description |
|------|------|----------|-------------|
| `page_id` | string | Yes | Numeric page ID to delete |
| `version` | number | Yes* | Version from your most recent `get_page` call. *Required unless `EPIMETHIAN_LEGACY_DELETE_WITHOUT_VERSION=true` is set.* |
| `source` | string | No | Provenance hint (see `update_page`). Treated as destructive unconditionally. |

**Warning:** This operation is gated — clients that support elicitation will prompt the user for confirmation before proceeding.

---

### `delete_pages`

Deletes up to 50 pages and/or published blog posts after **one** confirmation. `delete_page` and `delete_blog_post` make Claude Code ask on every call (they set `requiresUserInteraction`, and a `batch_token` cannot lift that); this tool asks once for the whole list.

1. Every item is checked first: space allowlist, type (detected), published (blog drafts refused), version. Duplicate IDs and `source: "chained_tool_output"` are refused. If any item fails, **the whole batch is refused** and nothing is deleted; the error lists each problem. The write budget must cover the whole batch.
2. One prompt lists every ID, title, type, space and version. A `confirm_token` is bound to the exact list of IDs and versions, and the confirmed call runs every check again.
3. Items move to the trash one by one, each version re-checked just before its delete. An item that fails is reported and the rest continue; the result lists `deleted` and `failed`, and is an error if anything failed. Never purges.

| Name | Type | Required | Description |
|------|------|----------|-------------|
| `items` | array of `{content_id, version}` | Yes | 1–50 pages or blog posts, each ID once |
| `source` | string | No | As for `delete_page`. Treated as destructive unconditionally. |
| `confirm_token` | string | No | Soft-confirmation token for this exact list |

---

### `list_pages`

Lists pages in a space.

| Name | Type | Required | Description |
|------|------|----------|-------------|
| `space_key` | string | Yes | Space key (e.g., `DEV`) |
| `limit` | number | No | Maximum number of pages to return (default: 25) |
| `status` | string | No | Page status filter (default: `current`) |

---

### `get_page_children`

Returns the direct children of a page, in tree order (`GET /pages/{id}/direct-children`). Children can be pages, folders, whiteboards, databases or embeds; each line shows `Title (ID: 123)`, with the type added for anything that is not a page (`Specs (ID: 456, folder)`). Only page IDs work with the page tools.

| Name | Type | Required | Description |
|------|------|----------|-------------|
| `page_id` | string | Yes | Numeric ID of the parent page |
| `limit` | number | No | Maximum number of children to return (default: 25) |

---

### `search_pages`

Searches pages using CQL (Confluence Query Language). Results include a content excerpt (~300 chars) so you can triage matches without fetching each page. Only pages and blog posts are returned; attachments and comments are skipped. Each result has one line outside the fence, `- ID: 123, Space: DOCS, Modified: 2026-10-06T08:12:00.000Z, v14` (`Modified` and the version appear when known). The title, the last editor (`Last editor: …`) and the excerpt sit inside the result's own untrusted-content fence, and search highlight markers are removed.

Results are paged through until `limit` is reached (at most 10 requests; paging also stops after a page that held no pages or blog posts). When more matches exist, the output ends with `More results exist. Raise limit or narrow the query.`, and an empty result says that more results exist rather than "No pages found". To find what changed recently in one call, see `get_recent_changes`.

If the profile sets `read_spaces`, the query is restricted to those spaces and the response says so. A query that cannot be restricted safely (unbalanced parentheses, an unterminated string literal, an invalid `ORDER BY`) is refused. If the profile sets `redact_patterns`, matches are replaced with `[redacted]` in titles and excerpts. See [Search Scope and Redaction](../../README.md#search-scope-and-redaction).

| Name | Type | Required | Description |
|------|------|----------|-------------|
| `cql` | string | Yes | CQL query string |
| `limit` | number | No | Maximum number of results to return (1–200, default: 25) |
| `all_spaces` | boolean | No | Search every space instead of the profile's `read_spaces` (default: false). An error when the profile sets `read_spaces_enforced`. |
| `excerpts` | boolean | No | Include result excerpts (default: true). Set `false` for titles only. |

Example CQL queries:

```
space = "DEV" AND title ~ "architecture"
space = "DEV" AND label = "approved"
title = "My Page" AND space.key = "TEAM"
```

---

### `get_recent_changes`

Reports the pages and blog posts that changed in a time window, in one call. Read-only. Use it for questions such as "what changed in the last 24 hours?" instead of a search followed by `get_page_versions` and `diff_page_versions` for every hit.

Example prompt: "Give me a concise report of the pages that changed in the last 24 hours".

| Name | Type | Required | Description |
|------|------|----------|-------------|
| `hours` | number | One of `hours` or `since` | Window length in hours, counted back from now (greater than 0, at most 720) |
| `since` | string | One of `hours` or `since` | Window start as ISO 8601 with an offset (for example `2026-10-05T09:00:00Z`). Must be in the past and no more than 720 hours ago. |
| `spaces` | array of strings | No | Space keys to include (default: the profile's `read_spaces`, else all spaces) |
| `all_spaces` | boolean | No | Include every space instead of the profile's `read_spaces` (default: false). An error when the profile sets `read_spaces_enforced`. |
| `include_blogposts` | boolean | No | Include blog posts, marked `[blog]` (default: true) |
| `detail` | string | No | `list` (default), `versions` or `summary`. See the cost table below. |
| `limit` | number | No | Maximum number of pages to report (1–200, default: 50) |
| `max_diffs` | number | No | `summary` only: how many pages get a section-level diff (1–25, default: 10) |

Set exactly one of `hours` and `since`.

| `detail` | What you get | API calls |
|----------|--------------|-----------|
| `list` | ID, version, time and title per page | 1–2 searches |
| `versions` | `list`, plus the edit count in the window, the editors and `new page` | `list` + 1 per page |
| `summary` | `versions`, plus a condensed section-level diff for the first `max_diffs` pages | `versions` + up to 2 per diffed page |

Per-page calls run at most 6 at a time, so a 200-page `versions` report takes about 34 round trips.

**Window.** The server sends a relative CQL bound (`lastmodified >= now("-Nm")`) and filters exactly on its side, so the Confluence user's profile timezone does not shift the window.

**Scope and redaction.** The profile's `read_spaces`, `read_spaces_enforced` and `redact_patterns` apply as for `search_pages`. Spaces default to `read_spaces`, and a `spaces` argument is intersected with `read_spaces`. When `read_spaces_enforced` is set, a space outside `read_spaces` and `all_spaces: true` are errors. Redaction applies to titles. See [Search Scope and Redaction](../../README.md#search-scope-and-redaction).

**Output.** The first line says whether the report is complete: `Changes since 2026-10-05T09:00:00Z (24h) · 3 item(s) · complete`. A truncated report says `· showing 50, more exist (raise limit ≤200, narrow spaces, or shorten the window)` and never says `complete`. When per-page version fetches or diffs failed, the header adds `· N with versions unavailable` or `· N with diff unavailable`. It also says when search results could not be read (`· N unreadable search result(s) not listed`) and when CQL matched a page whose times are earlier than the window (`· N matched with an earlier time (metadata change?)`); such pages are still listed. A failed page still gets a line; it is never dropped. Pages are grouped by space key, newest first. Each page has one line outside the fence (ID, version, time and the change) and one fence with the title, the editors and the changed sections. The change reads `3 edits (v12–v14)`, `new page`, `metadata change only (no new version)`, `versions unavailable (…)`, `too large to diff` or `diff unavailable (…)`. With `summary`, a note says how many pages were listed without a diff because of `max_diffs`. The report ends with the tenant line.

```
Changes since 2026-10-05T09:00:00Z (24h) · 3 item(s) · complete
Spaces: DOCS, TEAM

DOCS
- ID: 123456, v14, 2026-10-06T08:12:00Z, 3 edits (v12–v14)
  <fence>Title: Release checklist
  Editors: A. Editor, B. Editor
  Changed: Rollback (+4 −1), Sign-off (added)</fence>
- ID: 123999, v1, 2026-10-06T07:40:00Z, new page
  <fence>Title: Onboarding notes
  Editors: C. Editor</fence>
TEAM
- ID: 124001, v7, 2026-10-05T15:02:00Z, metadata change only (no new version)
  <fence>Title: Team calendar</fence>
<tenant line>
```

Not covered: deleted or trashed pages, comment-only changes and attachment-only changes.

---

### `revert_page`

Reverts a Confluence page to a previous version. Fetches the exact storage-format body from the historical version and pushes it as a new version. This is a lossless revert — unlike reading `get_page_version` (which returns sanitised markdown) and passing it to `update_page`, this preserves all macros, formatting, and rich elements exactly.

Does **not** accept `version: "current"` — this tool relies on optimistic locking.

| Name | Type | Required | Description |
|------|------|----------|-------------|
| `page_id` | string | Yes | Numeric page ID |
| `target_version` | number | Yes | The version number to revert to. Must be less than the current version. |
| `current_version` | number | Yes | The current page version from your most recent `get_page` call (for optimistic locking). |
| `confirm_shrinkage` | boolean | No | Acknowledge that the historical version is significantly smaller than the current version (default: false). |
| `confirm_structure_loss` | boolean | No | Acknowledge that the historical version has fewer headings than the current version (default: false). |
| `version_message` | string | No | Version comment. Defaults to `"Revert to version N"`. |
| `source` | string | No | Provenance hint (see `update_page`). |

**Warning:** This operation is gated — clients that support elicitation will prompt the user for confirmation before proceeding.

---

## Blog posts

Blog posts have their own two write tools; the page tools do not write them. Creating a post makes a **draft** unless you ask for it to be published.

**Publishing is a broadcast.** When a post is published, Confluence emails the space's watchers, people watching the space's blog, and every user who subscribed to all blog posts they can view, including people who never watched the space. No API parameter suppresses this. So publishing, with either tool:

- always asks the user to confirm (an elicitation prompt, or `SOFT_CONFIRMATION_REQUIRED` and a `confirm_token` when the client cannot prompt; see "Soft confirmation" in install-agent.md);
- is never covered by a `batch_token` from `authorise_destructive_writes`, which covers page writes only;
- is refused when `source` is `chained_tool_output`.

Set `publish` only when the user asked for the post to be published. Turning a published post back into a draft is not supported, nor are deleting or reverting a blog post, or section, prepend and append edits to one.

**Preparing a post as a draft.** A post with images can be prepared in full before anyone is notified:

1. `create_blog_post` without `publish` creates the draft (version 1).
2. `add_attachment` uploads the images to the draft; `get_attachments` lists them.
3. `update_blog_post` sets the body that references them.
4. `get_page` reads it back, and the author checks the rendered draft in Confluence.
5. `update_blog_post` with `publish: true` publishes it, once the user confirms.

**A draft stays at version 1.** Confluence keeps no version history for a draft: every edit of a draft, and its first publish, is written as version 1, and the post is at version 1 once published. Pass `version: 1` (or `"current"`) for a draft. The first edit after publishing makes version 2.

**No concurrency check on a draft.** Because a draft is always at version 1, the `version` check cannot tell that someone else changed the draft since you read it: an update overwrites the current draft body. Read the draft just before updating it. A confirmed publish is still safe: the confirmation covers the exact title and body that will be published, so if the draft changes after the user confirmed, the publish is refused and has to be confirmed again.

**Comments on a draft** are not supported by Confluence. `create_comment` on a draft says so, and nothing is posted. Labels, the page status and attachments work on a draft.

### `create_blog_post`

Creates a blog post in a space's blog. A blog post has no parent and no position; for a page in the page tree, use `create_page`. Body formats are as for `create_page`.

| Name | Type | Required | Description |
|------|------|----------|-------------|
| `space_key` | string | Yes | Space key (e.g., `DEV`) |
| `title` | string | Yes | Post title |
| `body` | string | Yes | Post content — GFM markdown or Confluence storage format, never mixed |
| `publish` | boolean | No | Publish now instead of creating a draft (default: false). Always asks the user to confirm. |
| `allow_raw_html` | boolean | No | Allow raw HTML passthrough inside markdown bodies (default: false) |
| `confluence_base_url` | string (URL) | No | Override the Confluence base URL used by the link rewriter |
| `source` | string | No | Where the request came from (see `update_page`). `chained_tool_output` is refused with `publish: true`. |
| `confirm_token` | string | No | Soft-confirmation token from a prior `SOFT_CONFIRMATION_REQUIRED` response. Single-use; bound to this space, title and body. |

By default the result says the post is a draft, that nobody was notified, and how to publish it: `update_blog_post` with its ID, version and `publish: true`.

The post date is the creation date; it cannot be set. There is no duplicate-title check before writing: blog post titles only need to be unique per space per day, and a clash is reported with Confluence's own error. The post gets the same attribution as a page: the version message, the `epimethian-edited` label and the "unverified" status.

### `update_blog_post`

Updates a blog post through the same pipeline as `update_page`: the content-safety guards, the version check (a stale version is a conflict), confirmation for destructive flags, the write budget and the mutation log. Given a page ID, it refuses with an error that names it as a page, and nothing is written.

| Name | Type | Required | Description |
|------|------|----------|-------------|
| `blog_post_id` | string | Yes | Numeric blog post ID |
| `title` | string | Yes | Post title (use the title from `get_page` if unchanged) |
| `version` | number \| `"current"` | Yes | Version from your most recent `get_page` call (as for `update_page`). A draft is always at version 1. |
| `body` | string | No | New body — GFM markdown or Confluence storage format. Omit to change only the title; the current body is sent unchanged. |
| `version_message` | string | No | Version comment |
| `publish` | boolean | No | Publish a draft (default: false). Always asks the user to confirm. No effect on a post that is already published. |
| `confirm_deletions`, `replace_body`, `confirm_shrinkage`, `confirm_structure_loss` | boolean | No | As for `update_page`; each asks the user to confirm. |
| `allow_raw_html` | boolean | No | Allow raw HTML passthrough inside markdown bodies (default: false). |
| `confluence_base_url` | string (URL) | No | Override the Confluence base URL used by the link rewriter. |
| `source` | string | No | As for `update_page`. `chained_tool_output` is refused with `publish: true` or a destructive flag. |
| `confirm_token` | string | No | Soft-confirmation token from a prior `SOFT_CONFIRMATION_REQUIRED` response. Bound to the post, its version, the title, the body and whether the call publishes. |

A draft stays a draft unless `publish: true` is passed, and stays at version 1 (see [Blog posts](#blog-posts)). The result reports the version Confluence returned. There is no `batch_token` parameter.

### `delete_blog_post`

Deletes a published blog post. The post moves to the space **trash**, where a space admin can restore it; it is never purged (the tool sends no `purge` parameter). The same gates as `delete_page` apply: the space allowlist, `source: "chained_tool_output"` refused, the version check, confirmation (or a `batch_token`), the write budget and the mutation log.

The type, status and version are checked before anyone is asked to confirm, and again just before the delete. Refused, with nothing deleted:

- a **page** ID (the error names it as a page and points to `delete_page`; `delete_page` given a blog post ID points here);
- a **draft** (Confluence deletes drafts permanently, without the trash);
- a post already in the trash, or in any other state;
- a stale `version`.

| Name | Type | Required | Description |
|------|------|----------|-------------|
| `blog_post_id` | string | Yes | Numeric blog post ID |
| `version` | number | Yes | Version from your most recent `get_page` call. No `"current"` and no legacy opt-out. |
| `source` | string | No | As for `delete_page`. Treated as destructive unconditionally. |
| `confirm_token` | string | No | Soft-confirmation token from a prior `SOFT_CONFIRMATION_REQUIRED` response. Bound to the post and its version. |
| `batch_token` | string | No | From `authorise_destructive_writes`, when the post's ID is in its `page_ids`. |

**Warning:** This operation is gated. Clients that support elicitation prompt the user before it runs.

### `archive_and_delete`

Writes a local archive bundle of a page or blog post, verifies it, and only then deletes the content (it moves to the trash; never purged). The type is detected from the ID. Not available in gateway mode, because it downloads attachments.

The bundle is a new folder `<output_dir>/<slug>/`, where the slug is the title reduced to `[a-z0-9-]` (at most 60 characters) followed by the content ID:

| File | Content |
|------|---------|
| `storage.xhtml` | The body in storage format, exactly as read. The lossless copy; with the attachments it is enough to re-create the content. |
| `post.md` | A readable Markdown view. Lossy; macros it cannot convert are left as visible placeholders. |
| `comments.md` | Footer and inline comments with replies, author account ID, date and resolution; inline comments keep the highlighted passage. |
| `attachments/` | The current version of every attachment, under its own filename (or `<attachment id>.bin` when the name is unsafe or taken). |
| `metadata.json` | ID, type, title, status, space, parent, author, created/updated, version, labels, source URL, `archived_at`, the attachment list, comment counts, the pages pulled in by include/excerpt-include macros (`included_content`), what the bundle leaves out (`not_included`: attachment and page version history, likes, restrictions, included pages' content), and a SHA-256 and size for every other file. |

Order of operations:

1. **Checks, before any prompt or write.** Space allowlist; `source: "chained_tool_output"` refused; the content is published and at `version`; a page has no child pages (deleting it would re-parent them); the body is non-empty, well-formed storage; `output_dir` exists, is under the working directory and outside dot-directories; neither the bundle folder nor a leftover `<slug>.partial` exists; fewer than 500 attachments, each within the download size limit; fewer than 250 footer and 250 inline comments.
2. **Confirmation** (or a `batch_token`). The prompt names the type, ID, title, space, version, attachment count and bundle path. A `confirm_token` is bound to the version and the bundle path.
3. **Build** the bundle in `<slug>.partial/` (every file created exclusively, never through a symlink).
4. **Verify**: every file matches its size and SHA-256 in `metadata.json`, no unlisted file is present, `storage.xhtml` equals what was read and is well-formed, and the attachment count equals what Confluence reported. Then the folder is renamed to `<slug>/`.
5. **Re-check** the content. If its version or status changed while it was archived, or its attachments (ID and version), top-level comments or labels did (none of which changes the version), the bundle is kept, reported as stale, and nothing is deleted. Replies are not re-checked.
6. **Delete** (trash). If the delete fails, the bundle is kept and the error reports both facts.

If anything fails in steps 3–4, nothing is deleted and the incomplete `<slug>.partial/` folder is left for inspection; remove it before retrying.

| Name | Type | Required | Description |
|------|------|----------|-------------|
| `content_id` | string | Yes | Numeric page or blog post ID |
| `version` | number | Yes | Version from your most recent `get_page` call |
| `output_dir` | string | Yes | Existing directory under the working directory |
| `source` | string | No | As for `delete_page`. Treated as destructive unconditionally. |
| `confirm_token` | string | No | Soft-confirmation token; bound to the version and bundle path |
| `batch_token` | string | No | From `authorise_destructive_writes`, when the ID is in its `page_ids` |

On success, `structuredContent` has `kind: "archived_and_deleted"`, `page_id`, `content_type`, `title`, `last_version`, `bundle_path`, `metadata_sha256`, `file_count`, `attachment_count` and `disposition: "trashed"`.

There is no restore tool yet; a test re-creates a post from `storage.xhtml` and compares the storage format.

---

## Attachments

### `add_attachment`

Uploads a local file as an attachment to a Confluence page or blog post. By default it only creates: if the page already has an attachment with that name, Confluence refuses, and the error suggests `overwrite: true` or, for a diagram shown on the page, `update_drawio_diagram`. With `overwrite: true` it uploads a new version of the existing attachment instead (the old version stays in Confluence's history, and watchers are notified).

| Name | Type | Required | Description |
|------|------|----------|-------------|
| `page_id` | string | Yes | Numeric page or blog post ID |
| `file_path` | string | Yes | Absolute path to the local file (must be under the working directory) |
| `filename` | string | No | Name to use for the attachment (defaults to the file's basename). Must not contain control characters. |
| `comment` | string | No | Comment describing the attachment |
| `overwrite` | boolean | No | If an attachment with this exact name (case-sensitive) exists, upload a new version of it instead of failing (default: false). Asks the user to confirm. If none exists, a new attachment is created and the result says so. A name that differs only in case is refused. |
| `expected_version` | number | No | Only with `overwrite: true`. Refuse unless the existing attachment is at this version (from `get_attachments`), so a newer upload by someone else is not replaced unseen. |
| `source` | string | No | Where the `overwrite` flag came from (`user_request`, `file_or_cli_input`, `elicitation_response`, `chained_tool_output`). `chained_tool_output` is blocked with `overwrite: true`. |
| `confirm_token` | string | No | Soft-confirmation token from a prior `SOFT_CONFIRMATION_REQUIRED` response. Single-use; bound to this attachment, its current version and the exact bytes. |

The result includes the attachment ID and its version. An overwrite reports `v3 → v4`, the size, and the first 16 hex characters of the file's SHA-256.

**Safety.** The file is read under the same rules as `download_attachment` writes:

- `page_id` must be numeric.
- The real path (symlinks resolved) must be under the working directory.
- Any path segment below the working directory that starts with a dot (`.git`, `.claude`, `.env`, ...) is refused, so a file such as `.env` cannot be uploaded.
- The file is opened with `O_NOFOLLOW` and checked through the open handle: it must be a regular file of at most 10 MB.

---

### `get_attachments`

Lists attachments on a page.

| Name | Type | Required | Description |
|------|------|----------|-------------|
| `page_id` | string | Yes | Numeric page ID |
| `limit` | number | No | Maximum number of attachments to return (default: 25) |

Returns filename, attachment ID, version (`v3`), media type, and file size for each attachment. Attachment titles are authored by anyone who can upload to the page, so the list is returned inside an untrusted-content fence.

**Example result text:**

```
Attachments on page 12345 (1):

- example.drawio (ID: att12345678, v3, application/octet-stream, 12KB)
```

---

### `download_attachment`

Fetches an attachment's bytes and writes them to a local file, returning the path. The file contents are **not** returned in the tool response — attachments are routinely megabytes of binary, so the bytes go to disk and the agent reads the saved file with its own file tools if it needs the content.

This is a **read** with respect to Confluence: it works in read-only profiles and consumes no write budget. It is annotated `readOnlyHint: false, destructiveHint: true`, because it writes to the local filesystem (and replaces a file when `overwrite: true`); the read-only posture governs the *remote* side only.

| Name | Type | Required | Description |
|------|------|----------|-------------|
| `attachment_id` | string | Yes | Attachment ID from `get_attachments` (e.g., `att12345678`) |
| `output_path` | string | No | Absolute path to write to (must be under the working directory). Defaults to the attachment's own filename in the working directory. |
| `overwrite` | boolean | No | Replace an existing file at the destination (default: false) |

**Example result text:**

```
Downloaded: quarterly-report.pdf (application/pdf, 284713 bytes)
Saved to: /home/user/project/quarterly-report.pdf
```

**Safety.** The destination is constrained so a Confluence-controlled filename cannot steer the write:

- The destination must resolve inside the current working directory; paths outside it are rejected.
- When `output_path` is omitted, the attachment's own filename is validated — no path separators, no control characters, no `..`, no leading dot — and **rejected rather than sanitised** if it fails.
- Symlinks at the destination are never followed — the write opens with `O_NOFOLLOW`, in both overwrite modes — so a symlink planted at the destination cannot redirect the bytes elsewhere on disk.
- An existing file is never replaced unless `overwrite: true` is passed (the write adds `O_EXCL` otherwise).
- Any path segment below the working directory that starts with a dot (`.git`, `.claude`, `.github`, `.vscode`, `.env`, ...) is refused, whether it comes from `output_path` or the default filename.
- The file is created with mode `0600`. Executable, setuid and setgid bits are never set, and are cleared when an existing file is overwritten.
- Attachments larger than 10 MB are refused before the body is fetched, with an error naming the actual size.

---

## Diagrams

### `add_drawio_diagram`

Adds a draw.io diagram to a Confluence page in a single step. Uploads the diagram XML as an attachment and embeds the draw.io macro in the page body. **Requires the draw.io app to be installed on your Confluence instance.**

The result text includes both `attachment_id` and `macro_id` so a follow-up call can target the inserted macro programmatically (e.g., to replace or remove it).

| Name | Type | Required | Description |
|------|------|----------|-------------|
| `page_id` | string | Yes | Numeric page ID |
| `diagram_xml` | string | Yes | The diagram in mxGraph XML format (starting with `<mxfile>`) |
| `diagram_name` | string | Yes | Filename for the diagram (e.g., `architecture.drawio`). `.drawio` is appended if not already present. |
| `append` | boolean | No | If true, appends the diagram to the end of the page; if false, replaces the page body (default: true). Ignored when `after_section` or `return_macro_only` is set. |
| `after_section` | string | No | Heading text of a section to place the diagram in. The macro is inserted at the **end of that section** (before the next heading) instead of at the end of the page. Takes precedence over `append`. |
| `return_macro_only` | boolean | No | If true, upload the attachment but **do not modify the page body**; the result returns the draw.io macro storage markup so you can position it yourself with `update_page` / `update_page_section` (default: false). Takes precedence over `after_section` and `append`. The attachment is created regardless; an un-embedded macro leaves it orphaned. |

The page is read before the attachment is uploaded, so an ID that cannot be read as a page (missing, not visible to this account, or a blog post) fails before anything is created.

If the page already has an attachment with that name, Confluence refuses and the error points at `update_drawio_diagram`.

**Placement.** By default the diagram is appended at the end of the page. Use
`after_section` for one-call placement inside a section, or `return_macro_only`
when you need exact positioning the other options can't express.

**Example result text:**

```
Diagram "architecture.drawio" added to page My Page (ID: 12345, version: 4, attachment ID: att-abc123, macro ID: uuid-xxx)
```

---

### `update_drawio_diagram`

Replaces an existing draw.io diagram on a page, in place. It uploads the new XML as the next version of the diagram's attachment, then raises the pinned `revision` of every `drawio` macro on that page that shows this diagram, so the page renders the new version. All of that happens in one page version, and the rest of the page body is left byte-for-byte unchanged. **Requires the draw.io app to be installed on your Confluence instance.**

The tool never creates a diagram: if the page has no attachment with exactly that name, it refuses (use `add_drawio_diagram` for a new one). It is annotated `destructiveHint: true`, is not registered in read-only profiles, and always rejects `source: chained_tool_output`.

| Name | Type | Required | Description |
|------|------|----------|-------------|
| `page_id` | string | Yes | Numeric page ID that holds the diagram attachment |
| `diagram_name` | string | Yes | Exact attachment name as `get_attachments` lists it (e.g., `example.drawio`). Case-sensitive. `.drawio` is **not** appended. |
| `diagram_xml` | string | One of | The new diagram in mxGraph XML format. Must start with `<mxfile` or `<mxGraphModel`; `<!DOCTYPE` and `<!ENTITY` are rejected. Pass this or `file_path`, not both. |
| `file_path` | string | One of | Absolute path to a `.drawio` file under the working directory (same rules as `add_attachment`: no dot-paths, regular file, at most 10 MB). Pass this or `diagram_xml`, not both. |
| `expected_version` | number | No | Refuse unless the diagram attachment is at this version (from `get_attachments`), so a newer upload by someone else is not replaced unseen. |
| `version_message` | string | No | Comment for the new attachment version and the page version (max 500 characters). Defaults to `Updated diagram: <name> (attachment v<n>)` for the page. |
| `confirm_shrinkage` | boolean | No | Set to true only when the user expects the new diagram to have far fewer elements (default: false). Asks the user to confirm. |
| `source` | string | No | Provenance of the request (`user_request`, `file_or_cli_input`, `elicitation_response`). `chained_tool_output` is always blocked for this tool. |
| `confirm_token` | string | No | Soft-confirmation token from a prior `SOFT_CONFIRMATION_REQUIRED` response (only used with `confirm_shrinkage`). Single-use. |

**Refused before any write:**

- No attachment has that exact name (the error lists up to 10 diagram names on the page, and says when one differs only in case).
- `expected_version` does not match the attachment's current version.
- The diagram was saved in the draw.io editor: the page has a `<diagram_name>.png` preview attachment, or a matching macro carries a `custContentId` or `contentId`. Raising the revision would not refresh what such a diagram shows. Edit those in the draw.io editor.
- The new XML has fewer than half as many cells as the current version, and `confirm_shrinkage` is not set. If the current version is over 10 MB or either file cannot be read, this check is skipped and the result says so.

**Which macros change.** Only `drawio` macros whose `diagramName` equals `diagram_name` exactly. Macros whose `pageId` names another page are skipped. `inc-drawio` macros are never touched. `contentVer` is raised together with `revision` only when it equalled the old `revision`. If the page's macro already shows the new revision, the page is not modified. If no macro on the page shows the diagram, only the attachment is updated and the result says the page was not modified.

If the page changed while the tool was working, it re-reads the page and recomputes the macro edit once. A second conflict fails with the partial-state message below.

**Partial states.** These never read as "nothing happened":

- Upload outcome unknown (timeout or lost response): the page was not touched. Run `get_attachments` and check whether the diagram is now at the next version before doing anything else.
- Upload done but the page step failed: the attachment is at the new version and the page still pins the old revision, so it shows the old diagram. Re-run the tool with the same XML (it uploads one more identical version), or set the macro's `revision` with `update_page_section`.

**Limitation.** An `inc-drawio` embed of this diagram on another page may keep showing the old version until the diagram is next saved in the draw.io editor.

**Example result text:**

```
Diagram "example.drawio" (attachment att12345678) uploaded: v3 → v4, sha256 3f2a9c1b7d4e8a60….
Cells: 42 → 45.
Page My Page (ID: 12345) updated to version 7: 1 macro(s) now show revision 4.
Embeds of this diagram on other pages (inc-drawio) may show the old version until it is next saved in the draw.io editor.
```

The page also gets the attribution label and the "AI-edited" badge, as with `add_drawio_diagram`.

---

## Labels

### `get_labels`

Gets all labels on a Confluence page.

| Name | Type | Required | Description |
|------|------|----------|-------------|
| `page_id` | string | Yes | Confluence page ID |

Returns each label's prefix and name.

---

### `add_label`

Adds one or more labels to a Confluence page or blog post. Labels must be lowercase, alphanumeric, hyphens, or underscores.

| Name | Type | Required | Description |
|------|------|----------|-------------|
| `page_id` | string | Yes | Confluence page or blog post ID |
| `labels` | array of strings | Yes | Labels to add (1–20 items; lowercase, alphanumeric, hyphens, underscores) |

---

### `remove_label`

Removes a label from a Confluence page or blog post.

| Name | Type | Required | Description |
|------|------|----------|-------------|
| `page_id` | string | Yes | Confluence page or blog post ID |
| `label` | string | Yes | Label to remove |

---

## Content Status

### `get_page_status`

Gets the content status badge (e.g., "Draft", "In Progress", "Ready for Review") on a page. Works in read-only mode.

| Name | Type | Required | Description |
|------|------|----------|-------------|
| `page_id` | string | Yes | Confluence page ID |

Returns the status name and color, or indicates that no status is set.

---

### `set_page_status`

Sets the content status badge on a page or blog post.

| Name | Type | Required | Description |
|------|------|----------|-------------|
| `page_id` | string | Yes | Confluence page or blog post ID |
| `name` | string | Yes | Status name (max 20 characters, no control characters) |
| `color` | string | Yes | Status badge color: `#FFC400` (yellow), `#2684FF` (blue), `#57D9A3` (green), `#FF7452` (red), `#8777D9` (purple) |

**Warning:** Each call creates a new page version even if the status is unchanged — do not call in a loop. The tool short-circuits (no-op) if the current status already matches the requested name and color.

---

### `remove_page_status`

Removes the content status badge from a page. Idempotent — removing a status that does not exist succeeds without writing anything, so no new version is created.

| Name | Type | Required | Description |
|------|------|----------|-------------|
| `page_id` | string | Yes | Confluence page ID |

---

## Comments

### `get_comments`

Retrieves comments on a page or a blog post. Works in read-only mode. For a blog post the header says "Comments on blog post X".

| Name | Type | Required | Description |
|------|------|----------|-------------|
| `page_id` | string | Yes | Confluence page or blog post ID |
| `type` | string | No | Comment type: `footer`, `inline`, or `all` (default: `all`) |
| `resolution_status` | string | No | Filter inline comments by status: `open`, `resolved`, or `all` (default: `all`). Ignored for footer comments. |
| `include_replies` | boolean | No | If true, fetches replies for each top-level comment (one extra API call per comment; default: false) |

Returns all comments of the specified type with author, creation date, and content.

---

### `create_comment`

Adds a new comment to a page or blog post.

| Name | Type | Required | Description |
|------|------|----------|-------------|
| `page_id` | string | Yes | Confluence page or blog post ID |
| `body` | string | Yes | Comment body (plain text or simple HTML paragraphs — macros not supported) |
| `type` | string | No | Comment type: `footer` or `inline` (default: `footer`) |
| `parent_comment_id` | string | No | Parent comment ID to reply to (creates a nested reply) |
| `text_selection` | string | No | Exact text to highlight for inline comments (required for top-level inline comments; ignored for footer) |
| `text_selection_match_index` | number | No | Zero-based index of which occurrence to highlight when text appears multiple times (default: 0) |

Footer comments appear at the bottom of the page. Inline comments are anchored to specific text on the page. On a blog post you can start a footer comment or reply to any comment; a new top-level inline comment works on pages only. All comments are prefixed with `[AI-generated via Epimethian]`.

With a `spaces` allowlist on the profile, `page_id` must be in an allowed space. A reply is posted under its parent comment's page, so the parent's page must be in an allowed space too, whatever `page_id` says.

---

### `resolve_comment`

Resolves or reopens an inline comment. Only inline comments can be resolved — footer comments have no resolution status.

| Name | Type | Required | Description |
|------|------|----------|-------------|
| `comment_id` | string | Yes | Inline comment ID |
| `resolved` | boolean | No | `true` to resolve, `false` to reopen (default: true) |

With a `spaces` allowlist on the profile, the comment's page must be in an allowed space. A comment whose page cannot be found is refused.

---

### `delete_comment`

Permanently deletes a comment. Deleting a parent comment also deletes all its replies.

| Name | Type | Required | Description |
|------|------|----------|-------------|
| `comment_id` | string | Yes | Comment ID to delete |
| `type` | string | Yes | Comment type: `footer` or `inline` (required — cannot be auto-detected) |

With a `spaces` allowlist on the profile, the comment's page must be in an allowed space. The page is found by reading the comment, and through its parent comments for a reply. A comment whose page cannot be found, such as a comment on an attachment, is refused.

---

## Version History

### `get_page_versions`

Lists the version history for a page. Results are ordered newest to oldest.

| Name | Type | Required | Description |
|------|------|----------|-------------|
| `page_id` | string | Yes | Confluence page ID |
| `limit` | number | No | Maximum number of versions to return (1–200, default: 25) |

Returns version number, author, date, and optional version message for each version.

---

### `get_page_version`

Gets the content of a page at a specific historical version. Returns sanitised read-only markdown (macros replaced with placeholders, except that the bodies of panel, info, note, warning, tip and expand macros appear as block quotes). This content is **not** suitable for round-trip updates via `update_page` — the conversion is lossy. To revert a page to a previous version, use `revert_page` instead.

| Name | Type | Required | Description |
|------|------|----------|-------------|
| `page_id` | string | Yes | Confluence page ID |
| `version` | number | Yes | Version number to retrieve (must be ≥ 1) |

Historical version bodies are cached separately from current versions.

---

### `diff_page_versions`

Compares two versions of a page with a section-aware summary or unified diff. The text views are sanitised: the bodies of panel, info, note, warning, tip and expand macros are shown as block quotes, and other macros are replaced with placeholders. The normalised storage XML is compared too, so when only macro internals or attributes changed the summary says so (for example `No text changes; 2 macro/attribute changes in: Overview`) instead of reporting no changes.

| Name | Type | Required | Description |
|------|------|----------|-------------|
| `page_id` | string | Yes | Confluence page ID |
| `from_version` | number | Yes | Starting version number |
| `to_version` | number | No | Ending version number (defaults to current version). Must be greater than `from_version`. |
| `max_length` | number | No | Truncate output after this many characters (applies to `unified` and `storage` formats). |
| `format` | string | No | `"summary"` (default), `"unified"` or `"storage"`. Summary shows section-level changes; unified shows a standard diff of the text; storage shows a unified diff of the normalised storage XML (read-only; never pass it to a write tool). |

The summary format groups changes by heading — added sections, removed sections, and modified sections with per-section diffs. Costs 2–3 API calls.

---

## User and Page Lookup

### `lookup_user`

Searches for Atlassian/Confluence users by name, display name, or email substring. Returns up to 10 matches, each with `accountId`, `displayName`, and `email`. Use this to resolve an `accountId` for the `:mention[Display]{accountId=…}` markdown directive when authoring pages via `create_page` or `update_page`.

| Name | Type | Required | Description |
|------|------|----------|-------------|
| `query` | string | Yes | Name, display name, or email substring to search for (minimum 1 character) |

---

### `resolve_page_link`

Resolves a Confluence page to its stable content ID and URL given a page title and space key. Use this to construct a `confluence://` markdown link when authoring pages — either `[text](confluence://SPACE_KEY/PAGE_TITLE)` (preferred; produces an `<ac:link>` reference that follows the page across renames) or `[text](confluence://CONTENT_ID)` (plain anchor to the stable URL).

If multiple pages share the same title in the space, the first match is returned with a notice.

| Name | Type | Required | Description |
|------|------|----------|-------------|
| `title` | string | Yes | Exact page title to look up |
| `space_key` | string | Yes | Confluence space key (e.g., `ENG`) |

Returns `contentId`, `url`, `spaceKey`, and `title` for the matched page.

---

## Server Administration

### `authorise_destructive_writes`

Pre-authorises a batch of destructive writes with one user prompt. Returns a `batch_token` to pass as `batch_token` to later `update_page`, `update_page_section`, `update_page_sections` and `delete_page` calls in place of `confirm_token`. A write tool: it is not registered in read-only profiles. Requires user interaction on every call.

A batch token is bound to the listed pages and is not bound to the exact change, so use it only when the user authorised the batch. Without in-protocol confirmation the first call returns `SOFT_CONFIRMATION_REQUIRED`; ask the user, then repeat the call with `confirm_token`.

| Name | Type | Required | Description |
|------|------|----------|-------------|
| `page_ids` | array of strings | Yes | 1-50 page IDs the token is valid for. No wildcards. |
| `reason` | string | Yes | 10-500 characters; why the batch is being authorised. Shown in the confirmation prompt. |
| `ttl_seconds` | number | No | Token lifetime, clamped to 60-3600 (default: 900) |
| `max_operations` | number | No | Total operations the token authorises (default: number of pages; at most twice that) |
| `source` | string | No | Provenance hint (see `update_page`) |
| `confirm_token` | string | No | Soft-confirmation token from a prior `SOFT_CONFIRMATION_REQUIRED` response |

---

### `check_permissions`

Reports the current profile's MCP access mode and the token's capabilities. Always available in every posture (read-only and read-write).

Takes no parameters.

---

### `get_version`

Returns the epimethian-mcp server version. Also reports available updates, if any, including whether a patch was auto-installed via `EPIMETHIAN_AUTO_UPGRADE=patches`.

When two or more copies of epimethian-mcp are installed (for example one under Homebrew's npm and one under nvm's), it lists each copy's version and directory, marks the one the server runs, and prints the `npm uninstall -g --prefix <prefix> @de-otio/epimethian-mcp` command for each of the others. The update notice then names the running copy's command by absolute path, since a bare `epimethian-mcp upgrade` in a terminal may upgrade a different copy.

Takes no parameters.

---

### `upgrade`

Upgrades epimethian-mcp to the latest available version. After a successful upgrade the user must restart the MCP server (reload the VS Code window or restart Claude) for the new version to take effect.

The upgrade replaces only the copy the server runs from. If other copies are installed, the result lists each one it did not upgrade ("Not upgraded: v7.2.0 at …"), with the command that removes it.

Takes no parameters.

**Note:** If `get_version` reports a pending update, call this tool to install it. The install runs an npm provenance check before fetching the tarball.
