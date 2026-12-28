# Changelog

All notable changes to this project will be documented in this file.

The format is based on [Keep a Changelog](https://keepachangelog.com/en/1.0.0/),
and this project adheres to [Semantic Versioning](https://semver.org/spec/v2.0.0.html).

## [Unreleased]

## [7.7.1] - 2026-12-28 - security updates

### Security
- Updated dependencies to clear all open advisories: `cross-spawn`, `hono`,
  `css-what` and `domutils` (bundled into the CLI), `vite` and `semver`
  (development only). `node-html-parser` stays on 7: version 9 restructures
  markup the way a browser does, which could change page content on a round
  trip.

## [7.7.0] - 2026-12-01 - batch delete, blog delete, archive and delete

### Added
- `delete_blog_post(blog_post_id, version, source?, confirm_token?, batch_token?)`
  deletes a published blog post. The post moves to the space trash; the tool
  never purges. Drafts are refused (Confluence deletes them permanently). It
  has the gates of `delete_page`: space allowlist, `chained_tool_output`
  refused, version check, confirmation or `batch_token`, write budget,
  mutation log. Type, status and version are checked before the user is asked
  and again just before the delete. Tested against a mocked API only; the
  live DELETE path has not yet run against a real site.

- `archive_and_delete(content_id, version, output_dir, source?, confirm_token?, batch_token?)`
  writes a local archive bundle of a page or blog post (`storage.xhtml`,
  `post.md`, `comments.md`, `attachments/`, `metadata.json` with a SHA-256
  for every file), verifies it, re-checks that the content has not changed,
  and only then moves the content to the trash. Any failure before the delete
  leaves the content untouched; a failed delete keeps the bundle and reports
  both. Refuses drafts, pages with child pages and output outside the working
  directory. Not available in gateway mode. Like `delete_blog_post`, tested
  against a mocked API only.

- `delete_pages(items: {content_id, version}[], source?, confirm_token?)`
  deletes up to 50 pages and/or published blog posts after one
  confirmation, instead of one client prompt per `delete_page` call. Every
  item is checked before the prompt and again when the confirmed call
  arrives; any failing item refuses the whole batch. Items move to the trash
  one by one and are reported individually.

### Changed
- `delete_page` given a blog post ID now says it is a blog post and points to
  `delete_blog_post`, instead of reporting not-found.

## [7.6.1] - 2026-11-26 - fail-closed profile registry

### Fixed
- An unreadable profile registry (syntax error, unexpected shape, group- or
  world-writable permissions, a file or directory owned by another user,
  symlink) starts the server in recovery mode, whose tool names the problem and
  the fix; it is no longer treated as empty, which silently dropped a profile's
  restrictions. A registry that is group- or world-writable must be fixed with
  `chmod 600 ~/.config/epimethian-mcp/profiles.json`; a symlinked registry must
  be replaced with a regular file. 7.6.1 fails closed on problems with the
  file itself (unparseable, wrong shape, permissions, file type); a mistyped
  value inside a profile, such as `"readOnly": "true"`, is not yet rejected.
- CLI commands no longer overwrite an unreadable profile registry; `setup` and
  `profiles --remove` check it before touching the keychain. Writes are flushed
  to disk, take a lock so two commands cannot overwrite each other, keep the
  version before the last CLI change in `profiles.json.bak` (replaced only by
  a write that succeeds), and keep unknown top-level keys. A refused lock
  names the lock file, which can be deleted when no other epimethian-mcp
  command is running.
- `setup` asks every question before it writes anything, then saves the
  profile and its access mode in one registry write before the keychain, so
  an interrupted setup no longer leaves a profile without its access mode
  (which made the server detect the mode from the token). When a later step
  fails, the error says what was already changed.
- `fix-legacy-links` refuses to run when the profile registry is unreadable,
  also with `--i-understand-multi-tenant`.
- The write-allowlist refusal no longer names a CLI flag that does not exist.

## [7.6.0] - 2026-11-22 - gateway mode and v2 reads

### Added
- **Gateway mode for scoped API tokens.** Atlassian's scoped tokens work only
  through `https://api.atlassian.com/ex/confluence/{cloudId}`. `epimethian-mcp
  setup --profile <name>` now asks "Is this a scoped API token?"; a yes stores
  the profile in gateway mode, bound to the tenant's sealed cloud ID. See
  `doc/user-doc/installation.md` for the scope list.
  - Every credentialed request must start with the gateway prefix for the
    sealed cloud ID; at each start the site's `tenant_info` must still return
    that cloud ID, and the scoped token is never sent to the site URL.
  - Tools that need the v1 API, which the gateway does not serve to scoped
    tokens, are not registered (13 of 41: search, attachment upload and
    download, the draw.io tools, labels, page status, recent changes, user
    lookup and link resolution). The server instructions name them.
  - The attribution label and the unverified badge (both v1) are skipped; the
    version comment with the Epimethian version is still written.
  - An optional token expiry date (`YYYY-MM-DD`) entered at setup is shown by
    `status`; the server warns 14 days ahead and refuses to start once it has
    passed.
  - Live-verified for reads with a read-only scoped token (2026-11-22); gateway
    writes are not yet verified.
- `scripts/live/v2-parity.mjs`: an opt-in, read-only probe that compares the v1
  and v2 answers for the reads above on chosen pages, printing only counts,
  statuses and hashes. Results: `doc/design/investigations/investigate-v1-v2-parity-2026-11.md`.

### Changed
- Attachment lists and lookups, version history and label reads now use the
  Confluence v2 API (`get_attachments`, `get_page_versions`, `get_labels`, the
  attachment lookup behind `add_attachment` with `overwrite` and the draw.io
  tools). Blog posts keep working: every read is routed to `/pages/...` or
  `/blogposts/...`. Output is unchanged except as noted below. Uploads, label
  writes and content status stay on v1, which has no v2 equivalent.
- Attachment lookup by name now reads every page of the answer, compares the
  title exactly (case-sensitive), treats no match as "not found" and refuses
  when two attachments have the same name, instead of picking one.
- `get_page_versions` shows each version's author from a v2 account id. Names
  come from one cached `users-bulk` lookup; if that fails the versions are
  still listed with `account <id> (name unavailable)`.
- A list cursor that points outside the Confluence API (another origin, another
  tenant prefix, another endpoint) is refused instead of followed.
- Reading a label list no longer fails a write that already succeeded when the
  legacy-label cleanup cannot read the page's labels.
- Historical page bodies (`get_page_version`, `diff_page_versions`, and the
  per-page diffs in `get_recent_changes`) are read from the v2 API with a
  fail-closed check: the answer must be the requested version, with a storage
  body, for the requested content, otherwise the read fails. A server that
  ignores `?version=` can no longer show the current body as an old version or
  turn a diff into "No changes".
- `revert_page` keeps reading the target version from the v1 API in site mode,
  because a revert writes the body it reads. The live probe found v1 and v2
  bodies byte-identical for 27 of 27 sampled versions, but the sample had no
  restored or legacy-editor version; the switch waits for those. The v1 read
  now asserts the version number too. In gateway mode (no v1) `revert_page`
  uses v2 with the same assertion.
- `get_attachments` may list files in a different order than before: the v2
  API orders them differently.
- The in-memory cache of historical bodies is keyed by source (v1 or v2), so a
  body from one API is never reused for, or compared against, the other.

### Fixed
- Attachment lists and name lookups ask for current attachments only
  (`status=current`) and drop any archived or trashed item in the answer, so an
  overwrite or a draw.io update can never add a version to an archived file,
  and a current file next to an archived one of the same name is no longer
  refused as ambiguous.
- The attachment lookup no longer relies on the server's `filename=` filter: it
  reads the page's whole current list and decides exact and case-only matches
  itself. With a case-sensitive server filter, `add_attachment` overwrite of
  `A.drawio` next to `a.drawio` still refuses, and the draw.io preview guard
  still sees `X.drawio.PNG`.
- v2 reads of an id of unknown type now read the page or blog post itself
  first and route on that answer; a sub-collection (attachments, labels,
  versions) answering 200 under `/pages/` no longer marks a blog post as a
  page.
- A missing version of an existing page or blog post is reported as such,
  not as "No page or blog post with id ...".
- v2 list cursors in the gateway's prefixed form
  (`/ex/confluence/{cloudId}/wiki/api/v2/...`) are followed when the prefix is
  exactly the sealed one and the cursor continues the same listing; another
  cloudId's prefix, and any `/ex/...` cursor in site mode, are refused.
- Gateway mode: credentialed requests (API calls, the connection check and the
  setup scope probe) never follow a redirect; a 3xx is an error, and a write
  that drew one is reported as "outcome unknown". Path parameters (`;`, `..;`,
  `%3b`) are refused under the gateway prefix. Site mode is unchanged.
- The tenant check, the connection check and the setup scope probe time out
  after 15 seconds instead of hanging.
- Gateway setup always asks for the tenant confirmation (`--yes` no longer
  skips it), requires an `*.atlassian.net` site unless
  `--allow-non-atlassian-host` is given, and strips control characters from the
  tenant name before printing or saving it.
- The setup scope check now says what it actually tested: "this token can /
  cannot update pages", and that other write scopes were not probed.
- Posture `detect`: the startup write probe counts only a 400, 404 or 409
  answer as write-capable. Any other answer (410, 429, 5xx, ...) is
  inconclusive, and an inconclusive probe now runs the session read-only with a
  warning (it used to default to read-write).
- Docs: the gateway-mode tenant guard is described as two legs on
  Epimethian's side, the sealed cloud ID (checked against the site's
  `tenant_info` at every start) and the gateway-prefix pin on every
  credentialed request. Atlassian probably does not bind a scoped token to one
  site; the docs recommend a separate Atlassian account per customer.
- The server and `epimethian-mcp status` ignored `--profile <name>` and read
  only `CONFLUENCE_PROFILE`, so every client snippet printed by setup (which
  passes `"args": ["--profile", "<name>"]`) started with "Missing Confluence
  credentials". Both now accept `--profile`. If `--profile` and
  `CONFLUENCE_PROFILE` name different profiles they refuse to start and name
  both, rather than pick one; a missing or invalid name is an error before any
  keychain read.
- Setup printed every tool for the mode ("Available tools in gateway mode
  (28)", write tools included) whatever posture was chosen. It now prints the
  tools the server will register for that mode and posture, from the server's
  own tables (14 for a read-only gateway profile); for posture `detect` it says
  the list depends on the startup probe and shows both possibilities.
- The OpenCode snippet note no longer tells 7.x users to "upgrade to v6.6.0":
  it describes soft confirmation, the default without a flag, and what the
  `EPIMETHIAN_ALLOW_UNGATED_WRITES` env var in the snippet turns off.
- Gateway mode with a read-only scoped token: the gateway refuses the dry-run
  page update with 401 `scope does not match`, not 403 (live check
  2026-11-22). The setup scope check now reads that answer as "this token
  cannot update pages" instead of "inconclusive", and posture `detect` resolves
  it to read-only from the probe instead of logging "probe threw unexpectedly".
  Any other 401 keeps its meaning; site mode is unchanged.
- Docs: the 12 gateway read scopes are confirmed for reads (live check
  2026-11-22); the write scopes are not yet verified. A scoped token gets 401,
  not 410, from v1 through the gateway; the 410 reports concern classic tokens.

## [7.5.0] - 2026-11-22 - security updates and agent hints

### Security
- Dependencies: zod 3.25 → 4.6.7 (memory exhaustion on oversized arrays,
  GHSA-mrhx-c7xc-m3w5) and markdown-it 14.3.3 (three quadratic-time parsing
  bugs); the bundled MCP SDK dependencies hono, @hono/node-server,
  body-parser, fast-uri and ip-address are on patched releases. Every
  patched version was at least two weeks old when it was picked. Tool
  schemas are unchanged for clients: every parameter that was required
  still is.
- CI and the publish workflow now start the bundled CLI before tests pass
  a release. zod 4 first built into a bundle that crashed at startup while
  every unit test passed.

### Added
- The server now sends MCP `instructions`: what the tools cover, where to
  start (`search_pages`, `get_page`), that wiki content is untrusted, and, in
  a read-write profile, how writes and confirmations work. Clients that load
  tools on demand (Claude Code's tool search) show the model only tool
  names and these instructions at session start.
- Claude Code hints in tool `_meta`: `get_page` and `search_pages` load up
  front (`anthropic/alwaysLoad`), and the large page reads (`get_page`,
  `get_page_by_title`, `get_page_version`, `diff_page_versions`) may return
  up to 200,000 chars before Claude Code moves the result to a file
  (`anthropic/maxResultSizeChars`; its default of 50,000 is what a page read
  at the default `max_length` crosses). Other clients ignore both keys.
- Every Confluence version comment Epimethian writes on a create or update
  now links the project repo next to the Epimethian version, e.g.
  `Updated by Claude Code (via Epimethian v7.5.0, https://github.com/de-otio/epimethian-mcp)`.
  When a long `version_message` would push the comment past Confluence's
  500-char limit, the caller's text is shortened instead of the attribution,
  link and `[destructive: ...]` flags.

### Changed
- `get_page_children` uses `GET /pages/{id}/direct-children`; the
  `/pages/{id}/children` endpoint it called is deprecated in the v2 API. The
  result now includes folders, whiteboards, databases and embeds, with the
  type shown for anything that is not a page, and is in tree order.
- An HTTP 410 from Confluence (Atlassian removed the endpoint, seen first on
  v1 endpoints behind the `api.atlassian.com` gateway) now says so, names
  the endpoint, says that this request was not applied but earlier steps of
  the same tool call may have been, and points to `epimethian-mcp upgrade`,
  instead of a bare status the agent might retry.

### Fixed
- A profile with `posture: "detect"` whose token the startup probe found
  read-only still registered the write tools (each write then failed with
  403), because tools were registered from the configuration read before the
  probe ran. Such a profile now starts read-only, with the read-only banner
  and instructions, as `"detect"` was meant to work.
- An expired or invalid API token told the agent to run
  `epimethian-mcp login <profile>`, a command that does not exist. It now
  points to `epimethian-mcp setup --profile <profile>` and says that
  Atlassian tokens expire after at most a year.

## [7.4.1] - 2026-10-15

### Fixed
- A blog post draft can now be prepared in full before it is published:
  - `add_attachment` and `get_attachments` work on a draft. Before, an upload
    to a draft failed with "Resource not found", which blamed the token's
    permissions.
  - `update_blog_post` on a draft no longer fails with "400 DRAFT blogposts do
    not support multiple versions". A draft stays at version 1 on every edit,
    as Confluence requires, and publishing a draft sends version 1 too, so it
    no longer fails after the user confirmed it. The result reports the
    version Confluence returned.
  - `set_page_status`, `get_page_status` and `remove_page_status` work on a
    draft, and the "unverified" status badge is set on drafts. Before, the
    badge failed with a warning.
  - `create_comment` on a draft says that Confluence takes no comments on
    drafts, instead of "Resource not found".
- `create_blog_post` and `update_blog_post` on a published post report the
  version the post is at after the "unverified" status badge, which Confluence
  counts as a version of its own. Before, the next update with the reported
  version failed with a version conflict.
- The `update_blog_post` confirmation now covers the title, so a confirmed
  publish cannot go out under a different title.
- A second installed copy of epimethian-mcp is now visible. With two global
  copies (one under Homebrew's npm and one under nvm's, say), an upgrade
  replaced the copy it ran from while the MCP client kept starting the other,
  and `get_version` went on showing the old version with no clue why. Now:
  - the server prints the installed copies to stderr at startup, and
    `get_version` lists them, marking the one the server runs and giving the
    `npm uninstall -g --prefix <prefix> @de-otio/epimethian-mcp` command for
    each of the others. Copies are found on PATH and under the usual npm
    prefixes (Homebrew, `/usr/local`, `/usr`, `~/.npm-global`, every nvm Node
    version), so a copy missing from the IDE's PATH is still found;
  - the update notice names the running copy's command by absolute path
    when there are two or more copies, since a bare `epimethian-mcp upgrade`
    may upgrade a different one;
  - `epimethian-mcp upgrade` says which copy it is about to upgrade, and the
    CLI and the `upgrade` tool list every copy they did not upgrade;
  - `epimethian-mcp status` starts with the installed copy, or all of them,
    even when no credentials are configured.

  The installation guide now recommends the absolute path from
  `which epimethian-mcp` as the MCP config's `command`, and its
  troubleshooting section covers this case.

## [7.4.0] - 2026-10-15 - write blog posts

### Security
- `resolve_comment`, `delete_comment`, and `create_comment` replies now obey
  the profile's `spaces` allowlist. Before, with an allowlist set, an agent
  could resolve or delete a comment in any space it could read, by comment ID,
  and could reply to one by pairing its ID with an allowed `page_id`. The
  space is now taken from the page or blog post the comment belongs to, read
  from the comment and, for a reply, from its parents. A comment whose page
  cannot be found is refused. Without an allowlist, nothing changes and no
  extra request is made.

### Added
- `create_blog_post` creates a blog post in a space's blog. It makes a
  **draft** by default: nobody is notified, and the result says how to
  publish it. `publish: true` publishes at once.
- `update_blog_post` updates a blog post through the same pipeline as
  `update_page`: content-safety guards, version check (a stale version is a
  conflict), confirmation for destructive flags, write budget, mutation log
  (`create_blog_post` / `update_blog_post` operations) and attribution.
  `publish: true` publishes a draft. A published post cannot be turned back
  into a draft. Given a page ID it refuses, naming it as a page.
- Publishing a blog post emails the space's watchers and everyone subscribed
  to all blog posts, and cannot be done quietly. So publishing, with either
  tool, always asks the user to confirm (elicitation, or
  `SOFT_CONFIRMATION_REQUIRED` and a `confirm_token`), is never covered by a
  `batch_token`, and is refused when `source` is `chained_tool_output`. To
  allow page writes but not blog posts, deny the two tools in the profile's
  tool list.
- Not included: deleting or reverting a blog post, section, prepend and
  append edits to one, and setting the post date.

### Changed
- The `spaces` allowlist resolves blog posts. A blog post ID is judged by the
  space the post is in, like a page. Before, the allowlist looked every ID up
  as a page, so with an allowlist the label, status, attachment and comment
  tools refused a blog post ID, while without one they changed it. A blog post
  whose space cannot be determined is refused, including when `/blogposts`
  answers with a server error.
- Labels, status, attachments and comments on a blog post are allowed, with
  or without an allowlist. `add_label`, `remove_label`, `set_page_status`,
  `add_attachment` and `create_comment` say "page or blog post". A new
  top-level footer comment on a blog post now names the post (`blogPostId`);
  a new top-level inline comment still works on pages only.

### Fixed
- `add_drawio_diagram` uploaded the diagram attachment before reading the
  page, so an ID it could not read (missing, not visible, or a blog post) left
  an orphaned attachment behind. It now reads the page first and uploads
  nothing when the read fails.
- `upgrade` (the MCP tool and the CLI command) failed its integrity check on
  every run, so no upgrade could succeed. It ran
  `npm audit signatures @de-otio/epimethian-mcp@<version>`, but that command
  ignores the package argument and audits the installed tree of the current
  directory, so it failed with "found no installed dependencies to audit". The
  check now installs the exact version into a temporary directory with
  `--ignore-scripts`, runs `npm audit signatures` there, and also requires the
  registry to list a provenance attestation for the package itself.
  An older install still runs the old check, so its `upgrade` cannot reach
  7.4.0: install it with `npm install -g @de-otio/epimethian-mcp@7.4.0`.
- `remove_page_status` no longer creates a new version of a page or blog post
  that has no status (GitHub issue #6). It reads the status first, as
  `set_page_status` does, and sends no DELETE when none is set; the result then
  ends with "(no-op: no status set)".

The compact reads and entity-tolerant matching planned as 7.4.0 in
`plans/field-session-findings-2026-10.md` are now planned as 7.5.0.

## [7.3.0] - 2026-10-15 - read blog posts

### Added
- `get_page` reads a blog post by ID as well as a page (GitHub issue #5). It
  tries `/pages/{id}` and falls back to `/blogposts/{id}` only on a 404, so
  page reads cost the same as before; a blog post read costs one extra request
  and is not cached. Blog post output has a `Type: blog post` line after `ID:`.
  `headings_only`, `section` and `format: "markdown"` work on blog posts. For a
  blog URL, pass the `<id>` from `/wiki/spaces/<KEY>/blog/<yyyy>/<mm>/<dd>/<id>/<slug>`.
- `get_comments` works on blog posts: footer, inline, `resolution_status` and
  `include_replies`. The header says "Comments on blog post X".

### Changed
- The tools that rewrite a page body (`update_page`, `update_page_section`,
  `update_page_sections`, `prepend_to_page`, `append_to_page`, `revert_page`,
  `add_drawio_diagram`, `update_drawio_diagram`, `delete_page`) still accept
  pages only. Given a blog post ID, they now refuse with an error that names it
  as a blog post, and nothing is written.
- `get_page` rejects a `page_id` that is not numeric; it was an unvalidated string.

Not included: blog post writes, `get_page_version` and `diff_page_versions` on
blog posts, and `get_page_by_title` for blog posts.

Unchanged: the label and status tools already accepted a blog post ID, and still
do. `add_label`, `remove_label`, `set_page_status` and `remove_page_status`
refuse one when the profile has a `spaces` allowlist.

The compact reads and entity-tolerant matching planned as 7.3.0 in
`plans/field-session-findings-2026-10.md` are now planned as 7.4.0.

## [7.2.1] - 2026-10-07 - upgrade fixes

### Fixed
- `epimethian-mcp upgrade` (and the `upgrade` tool) installed with whichever
  `npm` was first on PATH. With two npm installations side by side (for
  example Homebrew's and nvm's), it updated the other one, reported success,
  and left the copy the MCP client starts on the old version. It now installs
  into the npm global prefix that holds the running copy (`--prefix`), then
  reads the installed `package.json` and fails if the version did not change.
  A copy that is not an npm global install (a source checkout, an npx cache)
  is refused instead of installing somewhere else.
- `epimethian-mcp upgrade` said "Already on the latest version" when it could
  not reach the npm registry, and could skip the registry entirely if the
  server had checked within the last 24 hours. A manual upgrade now always
  asks the registry. When it cannot reach it, it says so and exits non-zero,
  unless an earlier check already recorded an update for this version, which
  it then installs. The `upgrade` tool now asks the registry too, instead of
  answering "already up to date" whenever no update had been recorded.

## [7.2.0] - 2026-10-07 - update attachments and draw.io diagrams in place

Plan: `plans/update-attachment-and-drawio-in-place.md`.

### Added
- `update_drawio_diagram` (destructive, write tool, not registered in
  read-only profiles; GitHub issue #3): replaces an existing draw.io diagram
  in place. It uploads the XML as the next version of the attachment named
  `diagram_name` (exact, case-sensitive; `.drawio` is not appended), then
  raises `revision` (and `contentVer` when it equalled the old revision) in
  every `drawio` macro on that page that shows the diagram, in one page
  version. The rest of the body stays byte-identical. Macros pointing at
  another page are skipped and `inc-drawio` is never touched.
  Parameters: `page_id`, `diagram_name`, `diagram_xml` or `file_path` (exactly
  one), `expected_version`, `version_message`, `confirm_shrinkage`, `source`,
  `confirm_token`.
- It never creates: no attachment with that exact name means a refusal. It
  also refuses, before any write, diagrams saved in the draw.io editor (a
  `<name>.png` preview sibling, or a macro with `custContentId`/`contentId`).
- Shrinkage guard: new XML with under half the cells of the current version is
  refused unless `confirm_shrinkage: true`, which asks the user to confirm.
  The XML must start with `<mxfile` or `<mxGraphModel`; `<!DOCTYPE` and
  `<!ENTITY` are rejected. On a page version conflict it re-reads and
  recomputes once.
- Partial states are spelled out: an unknown upload outcome leaves the page
  untouched (check `get_attachments`); an upload that succeeded followed by a
  failed page step says the attachment is at vN and the page still shows the
  old version (re-run, or use `update_page_section`). `source:
  chained_tool_output` is always blocked. Embeds of the diagram on other pages
  (`inc-drawio`) may show the old version until it is next saved in the editor.
- `add_attachment` gains `overwrite` (default `false`): upload a new version
  of the existing attachment with that exact name. It asks the user to confirm
  (soft-confirmation token flow, as the other gated tools) and is blocked with
  `source: chained_tool_output`. `expected_version` (only with `overwrite`)
  refuses if someone uploaded since. New `source` and `confirm_token`
  parameters. The result includes the attachment version.
- The mutation log records attachment replacements as `update_attachment`
  (attachment id, old to new version, first 16 hex of the SHA-256, source,
  outcome) and the page step as `update_drawio_diagram`.

### Changed
- `get_attachments` shows each attachment's version (`v3`), and the list is
  now inside an untrusted-content fence, because titles are tenant-authored.
- The duplicate-name error of `add_attachment` now suggests `overwrite: true`
  or `update_drawio_diagram`; that of `add_drawio_diagram` points at
  `update_drawio_diagram`.
- `add_attachment` is stricter about what it reads: `page_id` must be numeric;
  `file_path` may not be in a dot-directory or be a dot-file (`.env`,
  `.git/...`), must be a regular file of at most 10 MB, and is read through
  `O_NOFOLLOW` with `fstat` on the open handle; `filename` rejects control
  characters.
- The server now has 39 tools.

### Fixed
- `get_version` and the startup banner showed a pending-update record left in
  the shared state file by another installed version (for example
  "v6.10.0 → v6.10.1" while running 7.1.0), and the `upgrade` tool would have
  installed that older release, a downgrade. A record now applies only if it
  was written by the running version and names a strictly newer semver
  release; others are cleared, and a stale record no longer suppresses the
  daily update check.

### Security
- `add_attachment` could upload any file under the working directory,
  including `.env` and `.git/config`, read it whole with no size cap, and
  re-open it by path after the symlink check. Uploads now refuse dot paths,
  cap at 10 MB, and read from a no-follow handle (see Changed).
- Replacing an attachment is a destructive flag (`overwrite`) and, for
  `update_drawio_diagram`, always blocked for `source: chained_tool_output`.
  New versions are uploaded with `minorEdit=false`, so watchers are notified,
  and every replacement is mutation-logged.
- Macro edits mask CDATA sections and comments while scanning, splice only
  numeric `revision`/`contentVer` values, and never run an XML parser over
  diagram input. Decompression for the cell count is capped at 64 MB per
  file (not per page), so a tenant-authored file of many small compressed
  pages cannot add up to gigabytes.
- `update_drawio_diagram` checks the page step before it uploads: the page
  body must be present and pass the usual pre-flight, and the write budget
  must have room for both writes. A refusal there no longer leaves an
  uploaded version that the page does not show. New XML whose compressed
  pages cannot be inflated (for example a truncated payload) is refused
  rather than skipping the shrinkage check.
- Attachment uploads (`add_attachment`, `add_drawio_diagram`,
  `update_drawio_diagram`) now count against the write budget.

## [7.1.0] - 2026-10-06 - recent-changes report

Plan: `plans/recent-changes-report.md`.

### Added
- `get_recent_changes` (read-only): one call reports the pages and blog
  posts changed in a window (`hours`, or `since` as ISO 8601 with offset;
  at most 720 hours). `detail` is `list` (search only), `versions` (adds edit
  count, editors and `new page`) or `summary` (adds a condensed section-level
  diff for the first `max_diffs` pages). Pages are grouped by space, newest
  first, with blog posts marked `[blog]`. The header says `complete` or
  `showing N, more exist`, and a failed per-page version fetch gives a
  `versions unavailable` line instead of dropping the page. The window uses a
  relative CQL bound and an exact server-side filter, so the user's profile
  timezone does not shift it.
- `read_spaces`, `read_spaces_enforced` and `redact_patterns` now also scope
  `get_recent_changes`, as they do `search_pages`. They still do not scope the
  other read tools.

### Changed
- `search_pages` results show the last-modified time and version outside the
  fence (`- ID: 123, Space: DOCS, Modified: …, v14`) and the last editor
  inside it. Results are paged through until `limit` is reached, and the
  output ends with `More results exist. Raise limit or narrow the query.`
  when there are more. Only pages and blog posts are returned; paging stops
  after a page that held none, and the empty result then says more exist.
- Version history tolerates an author without a display name or account id
  (`unknown user`) instead of failing the whole history.
- `search_pages` `limit` is capped at 200 (default 25).

## [7.0.0] - 2026-10-06 - field-session safety and reliability

Plan: `plans/field-session-findings-2026-10.md`.

### Breaking

- **`find_replace` matches exactly once.** In `update_page_section` and in
  each `update_page_sections` entry, every `find` must occur exactly once in
  the section. No match fails with `FIND_REPLACE_MATCH_FAILED`; several fail
  with `FIND_REPLACE_AMBIGUOUS` and the count. A pair with
  `replace_all: true` opts in to several occurrences. Overlapping
  occurrences are rejected even with `replace_all`.
- **`find_replace` placeholder rules.** A macro placeholder that would appear
  twice is always rejected (`DUPLICATED_TOKEN`), and so is one the section
  does not contain (`FORGED_TOKEN`). Dropped placeholders go through the
  `confirm_deletions` gate (elicitation, soft-confirmation token or
  `batch_token`), as in body mode.
- **Literal `[[epi:` text is refused.** If a page's prose contains a literal
  `[[epi:Tnnnn]]` string, `find_replace` and markdown body writes refuse the
  edit (`PLACEHOLDER_LITERAL_IN_PAGE`). `[[epi:` in an `append_to_page` or
  `prepend_to_page` body is refused (`INVENTED_TOKEN`).
- **`version: "current"` with placeholders is refused.** A `find_replace`
  pair, or a body (`update_page`, `update_page_section`, or an
  `update_page_sections` body entry), that contains a `[[epi:` placeholder
  must pass a numeric version (`PLACEHOLDER_NEEDS_PINNED_VERSION`).
  Placeholder ids are positional, so they are only meaningful against the
  version that showed them.
- **Section-write confirmation tokens are bound to the call.** A token is
  bound to the tool, page, section entries (body or pairs, with flags), the
  resulting storage hash and the page version; a token for one call no
  longer validates another.
- **Every page-body read is fenced.** `get_page` and `get_page_by_title`
  return section storage, section markdown, markdown and truncated bodies
  inside the untrusted-content fence with its canary (fence fields `body`,
  `section`, `markdown`). Reads are NFKC-folded and stripped of zero-width,
  bidi and control characters, as full reads already were. Page titles in
  `list_pages` and child listings are not fenced yet (planned for 7.2.0).
- **Markdown section view numbers placeholders from the section body.** The
  heading is rendered separately, so ids now match `find_replace` and body
  mode.
- `get_page_by_title` applies the same default `max_length` cap as
  `get_page`.
- **Search results are fenced per result.** A server-authored `ID` /
  `Space` line precedes each result's fence; only the title and excerpt are
  fenced, each collapsed to one line, so page text cannot imitate a result
  field. The v1 highlight markers are stripped.
- **The macro-loss guard fires on any drop in the macro count**, not only
  when every macro is removed, in every write mode (`update_page`,
  `update_page_section`, `update_page_sections`, `add_drawio_diagram` with
  `append: false`). `confirm_deletions: true` acknowledges the drop;
  `confirm_shrinkage` no longer does. Macros hidden inside a comment or a
  code body count as removed.
- **`find_replace` limits.** At most 50 pairs per section
  (`update_page_section`, and each `update_page_sections` entry), and a pair
  may not grow the section past 2,000,000 characters.
- **Tool annotations.** Every tool has a title and `readOnlyHint`,
  `destructiveHint`, `idempotentHint` and `openWorldHint`. `update_page`,
  `update_page_section(s)`, `add_drawio_diagram`, `revert_page`,
  `download_attachment`, label and status removal, and `upgrade` are
  `destructiveHint: true`. `delete_page`, `revert_page`, `delete_comment`,
  `authorise_destructive_writes` and `upgrade` set
  `_meta["anthropic/requiresUserInteraction"]`, so Claude Code prompts on
  every call.
- **`download_attachment` is no longer `readOnlyHint`.** It refuses any
  destination with a dot-prefixed path segment below the working directory
  (`.git`, `.claude`, `.env`, and so on) and never writes executable modes:
  an overwrite clears execute, setuid and setgid bits.
- **`authorise_destructive_writes` is a write tool**, so it is not
  registered in the read-only posture. Profile `allowed_tools` /
  `denied_tools` now accept `check_permissions`,
  `authorise_destructive_writes` and `update_page_sections`.
- Tool descriptions are at most 1,800 characters with the safety text first;
  worked examples are in `install-agent.md`.
- `@modelcontextprotocol/sdk` floor is `^1.32.1` and `zod` is `^3.25.76`.
  The Node requirement is unchanged.

### Added

- **`update_page_sections` accepts `find_replace` entries.** Each entry is
  `{section, body}` or `{section, find_replace}` (exactly one), applied in
  one PUT and one version. An aggregate content-safety guard runs on the
  merged page, and deletion ids are section-qualified (`Section#T0001`).
- **`find_replace` matches text copied from a fenced read.** If the exact
  bytes are not found, matching falls back to the fence's view (NFKD per
  code point, minus the stripped characters), so NBSP, `²` and zero-width
  characters copied from a read match. The result says when this was used,
  and the common prefix and suffix of `find` and `replace` keep their stored
  bytes.
- **`search_pages` parameters and scope settings.** `all_spaces` and
  `excerpts` (default true). Profile settings, edited in the profile
  registry JSON (no CLI flag): `read_spaces` (default search scope),
  `read_spaces_enforced` (makes `all_spaces` an error) and `redact_patterns`
  (literal, case-insensitive, Unicode-normalised; applied to search titles
  and excerpts only; patterns are never echoed). CQL that cannot be scoped
  safely (unbalanced parentheses, unterminated literals, a backslash outside
  a literal, invalid `ORDER BY`) is refused when scoping applies. These
  settings scope `search_pages` only; they are not a read boundary for
  `get_page`, `list_pages`, `get_page_by_title` or the other read tools.
- **`diff_page_versions` sees macro-only changes.** It compares normalised
  storage too (`No text changes; N macro/attribute changes in: …`) and
  accepts `format: "storage"` for a unified diff of normalised storage.
  Panel, info, note, warning, tip and expand bodies are rendered as block
  quotes in the markdown view, so `get_page_version` markdown output
  changes as well.
- **HTTP timeouts, retry and concurrency cap.** Timeouts are 30 s for reads,
  60 s for writes and 120 s for transfers; `EPIMETHIAN_HTTP_TIMEOUT_MS`
  scales them, clamped to 5 to 300 s. GET and HEAD retry on 429 and 503 with
  `Retry-After` up to 60 s, at most 3 attempts. A process-wide cap of 6
  concurrent requests applies, and comment-reply fan-out is chunked.
- **Unknown write outcomes are reported.** A write that times out, hits a
  network error, or gets a 502 or 504 after being sent raises
  `WriteOutcomeUnknownError`, is logged with outcome `unknown`, evicts the
  cached page and invalidates tokens. Writes to that page based on a newer
  version, including `version: "current"`, are refused until a complete,
  untruncated `get_page` / `get_page_by_title` body read; that read carries a
  note naming the earlier write's base version and the page's current
  version. Truncated, section, `headings_only` and no-body reads leave the
  mark in place. These writes are never retried. An unparseable 2xx answer
  to a page write, comment or attachment upload is treated the same way.
- **409 triage.** A 409 where the page has not moved past the sent version
  raises `ConfluenceApprovalRequiredError` for approval-required spaces and
  `ConfluenceUnexpectedConflictError` otherwise. Neither is retried or
  suggests retrying with a new version.
- **Frontmatter handling.** The `...` terminator is supported, only mapping
  or empty blocks are stripped, blocks over 64 KiB are not treated as
  frontmatter, and `headingOffset` accepts integers only.

### Changed

- **Placeholder restore is single-pass.** XML restored from one macro is
  never rescanned for further placeholders.
- The setup tool list and `KNOWN_TOOLS` match the registered tools.
- **`find_replace` refuses new comment delimiters and bare CDATA.** Adding
  `<!--`, `-->`, or CDATA outside a code or link body fails with
  `FIND_REPLACE_OPAQUE_MARKUP` (no opt-out). Write arrows as `--&gt;`, or use
  a storage `body`. Inserting links and code macros still works.
- **`find_replace` ambiguity counts what reads show.** A `find` that matches
  once byte-for-byte but more than once as a fenced read shows the text (an
  NBSP twin, for example) is `FIND_REPLACE_AMBIGUOUS`, with both counts. A
  `find` that itself contains such characters still targets its exact
  bytes.
- **Placeholder ids say where they apply.** Full-page markdown reads say
  their ids are for `update_page` only; section reads say theirs are local
  to that section. The section tools' descriptions and their
  `DELETIONS_NOT_CONFIRMED`, `INVENTED_TOKEN` and `FORGED_TOKEN` errors say
  the same.
- `diff_page_versions` (summary format) reports a section count instead of
  repeating heading text in the unfenced summary line; the names stay in the
  fenced `Section changes` list.

### Fixed

- **`spaces` allowlist checks by page id compared a numeric space id with
  configured space keys.** Writes addressed by `page_id` failed closed
  because the v2 API returns a numeric `spaceId` and the allowlist holds
  keys. The id is now resolved to its key, cached per tenant.
- **`update_page_sections` had no aggregate guard.** Several sections that
  each stayed under the shrinkage threshold could together remove most of a
  page; the guards now run on the merged page.
- **A literal placeholder in a code macro could be expanded** by the old
  multi-pass restore into another macro's XML. Restore is now single-pass.
- `KNOWN_TOOLS` no longer omits `update_page_sections`,
  `authorise_destructive_writes` and `check_permissions`.
- The `diff_page_versions` storage macro-name scan is linear on unterminated
  macro tags and CDATA/comment openers and no longer reads inside CDATA or
  comments; a crafted page could previously block the event loop for
  seconds.

### Security

- `gray-matter` is removed in favour of a small frontmatter splitter that
  uses js-yaml 4 with `JSON_SCHEMA`. This clears the sprintf-js, argparse
  and js-yaml 3 advisory chain and gray-matter's JavaScript-engine
  frontmatter.
- `npm audit fix` updates `proxy-addr` (critical), `source-map-js` (high),
  `fast-uri` and `ip-address`, reached through the SDK and dev tooling.
  `npm audit` reports 0 vulnerabilities.
- `find_replace` can no longer hide a macro by wrapping it in a comment, a
  CDATA section or a plain-text body; a placeholder that ends up inside one
  is a deletion and goes through the `confirm_deletions` gate.
- Macro and diagram names shown in deletion errors, success notes and
  version messages are reduced to `[A-Za-z0-9 _.-]`, at most 64 characters.
- Closed two prompt-injection channels on read paths (tenant headings in the
  unfenced diff summary; forged `ID:` / `Space:` lines inside a search
  result fence), a CQL scope bypass via a backslash outside a literal, and a
  double-apply path after an unknown-outcome write.

### Planned

See `plans/field-session-findings-2026-10.md`. 7.2.0: `move_page`,
`delete_attachment`, new attachment versions, `insert_section`,
`rename_heading`, `grep`, a label memo, low-risk reads, fenced page titles
in listings, `read_spaces_enforced` on reads, confirmation before
`download_attachment` overwrites build or agent-instruction files, and
duplicate-heading disambiguation. 7.3.0: compact reads, entity-tolerant
matching and, if its precondition is resolved, R4.

## [6.10.1] - 2026-09-23 - code scanning fixes

### Security

- **CQL string escaping now escapes backslashes.** `resolve_page_link` and
  `lookup_user` build CQL queries from caller-supplied titles, space keys
  and names. Quotes were escaped but backslashes were not, so a value
  containing `\"` could close the string literal early and append further
  CQL clauses, and a value ending in `\` broke the query. Both call sites
  now share `escapeCqlString`, which escapes backslashes before quotes. The
  queries run as reads with the user's own credentials.
- **Comment sanitizer strips to a fixed point.** `sanitizeCommentBody`
  removed dangerous tags in a single pass, so a tag split around an inner
  one (`<scr<script>…</script>ipt>…</script>`) was reassembled by the
  removal itself. It now repeats until nothing more is removed.
- The CI workflow declares `permissions: contents: read`, so its
  `GITHUB_TOKEN` is read-only.

### Changed

- A heading round-trip test helper decoded `&amp;` first, which
  double-unescaped `&amp;lt;` to `<`; it now decodes `&amp;` last.

## [6.10.0] - 2026-09-16 - attachment download

### Added

- **`download_attachment` tool.** Fetches a Confluence attachment's bytes
  and writes them to a local file, returning the path. Closes the last gap
  in attachment handling: the server could already *list* (`get_attachments`)
  and *upload* (`add_attachment`) attachments, but an agent that found a
  template or document stored on a page had no way to get its contents and
  had to hand the task back to the user.

  The bytes are deliberately **not** returned inline. Attachments are
  routinely megabytes of binary; base64 in a tool result would consume the
  agent's context for no benefit, and the agent can read the saved file with
  its own file tools.

  Inputs: `attachment_id` (from `get_attachments`, e.g. `att12345678`),
  optional `output_path` (absolute, must be under the working directory;
  defaults to the attachment's own filename there), and `overwrite`
  (default `false`).

- **`download_attachment` is a read, and works in read-only profiles.** It
  carries `readOnlyHint: true`, is not gated by the write guard, and
  consumes no write budget. The asymmetry is intentional and documented:
  the tool writes to the *local* filesystem, while the read-only posture
  governs the *remote* side.

### Security

- The download destination is constrained so a Confluence-controlled
  filename cannot steer the write: the path must resolve inside the current
  working directory; an omitted `output_path` means the attachment's own
  filename is validated (no path separators, no control characters, no
  `..`, no leading dot) and **rejected rather than sanitised**; the write
  uses `O_NOFOLLOW | O_EXCL`, so a symlink at the destination is not
  followed and an existing file is never replaced unless `overwrite: true`.
- Attachments larger than 10 MB are refused *before* the body is fetched,
  with an error naming the actual size, so a large file cannot silently
  fill the disk.

## [6.9.1] - 2026-09-09 - dependency security updates

### Security

- **Cleared every open Dependabot alert (51 alerts across 18 packages).**
  All of the runtime advisories were in transitive dependencies — chiefly
  the MCP SDK's HTTP-server stack (`hono`, `@hono/node-server`,
  `express` → `body-parser` / `qs`, `express-rate-limit` → `ip-address`,
  `ajv` → `fast-uri`), plus `gray-matter` → `js-yaml` and
  `markdown-it` → `linkify-it`. Every one resolved inside the version
  ranges already declared, so **no runtime dependency in `package.json`
  changed** — the fix is a lockfile refresh. This package speaks MCP over
  the stdio transport only, so the HTTP-server advisories were not on its
  code path.

### Changed

- Dev tooling: `vitest` and `@vitest/coverage-v8` 3.x → 4.1.11, which
  clears the `@vitest/mocker` path-traversal advisory (the last
  development-scope alert), and `esbuild` 0.25 → 0.28.2. The esbuild bump
  puts the build and test toolchains on a single esbuild copy, which also
  keeps `npm ci` working under npm 10 as well as npm 11.
- Test doubles updated for vitest 4: it constructs mock implementations
  with `new`, and arrow functions are not constructible.
- `diffTokens` documents — and excludes from branch coverage — a guard
  whose `else` path is unreachable by construction. Both filtered arrays
  are the same preserved-ID set drawn from deduplicated sequences, so
  their lengths are always equal. vitest 4's AST-aware branch remapping
  surfaced it. No behaviour change.
- Added a test covering the validate-floor fast path in
  `confirmation-tokens`, for when the floor deadline has already elapsed.

## [6.9.0] - 2026-06-08 - page-relative section guards & draw.io placement

### Fixed

- **Section-edit safety guards are now measured against the whole page,
  not the isolated section.** Previously `update_page_section` /
  `update_page_sections` evaluated the shrinkage, structure-loss, and
  content-floor guards against the section *fragment*. A small, benign
  edit to a short section — e.g. removing one macro from a brief
  "References" section — read as a >50% "loss" and was rejected, with no
  way to proceed because the section tools did not expose
  `confirm_shrinkage`. The guards now project the change onto the full
  page (the section body swapped in place), so a small page-level change
  no longer trips a page-scale guard. The catastrophic-reduction content
  floor still applies, page-relative.

- The shrinkage-guard message no longer suggests "omit `replace_body`"
  (which is meaningless on the section tools); it now names the flag
  (`confirm_shrinkage`) and the tools that accept it.

### Added

- **`confirm_shrinkage` and `confirm_structure_loss` on
  `update_page_section` and `update_page_sections`.** A genuinely large
  *page-level* reduction made through a section edit can now be
  acknowledged in place, instead of forcing an escalation to a full-page
  `update_page`. Setting either flag routes through the same
  soft-confirmation gate as `confirm_deletions`.

- **`add_drawio_diagram` placement options.** Two new optional inputs
  remove the previous append-only limitation:
  - `after_section` — embed the diagram at the end of a named section
    instead of at the end of the page (one call).
  - `return_macro_only` — upload the attachment but leave the page body
    untouched, returning the draw.io macro markup so the caller can place
    it precisely via `update_page` / `update_page_section`.

## [6.8.0] - 2026-05-07 - parallel sub-agent batch confirmation

### Added

- **`authorise_destructive_writes` tool + `batch_token` field on every
  destructive tool.** Pre-authorise a batch of destructive Confluence
  writes with a single user prompt, then fan out the actual writes
  across many sub-agents (or just many calls) without each one going
  through its own elicitation round-trip.

  Why: a fan-out of N parallel `update_page(replace_body: true)` calls
  used to require N separate soft-confirmation prompts; many clients
  truncate the structured payload across sub-agent boundaries, and
  even when they don't, the user is now answering N prompts that the
  parent agent already aggregated into one. The batch_token model
  inverts that: ONE elicitation, then the token is passed into each
  destructive call as `batch_token: "btk_..."`.

  The token is page-id-scoped (no wildcards), TTL-bounded (60s–3600s,
  default 15 min), operation-bounded (default `page_ids.length`,
  capped at `× 2` for network-retry headroom), and validated against
  the resolved `cloudId`. Validation failures (wrong page, expired,
  exhausted, cross-tenant, malformed) fall through transparently to
  the per-call confirmation gate — agents see the normal
  `SOFT_CONFIRMATION_REQUIRED` response, NEVER a distinct error class
  (the validation-failure invariant prevents a token-state oracle).

  The token is **not** diff-bound — the user approves which pages may
  be written to and how many times, but not the exact bytes of each
  write. This is a real reduction in defence vs. the per-call
  `confirm_token` flow against page-content-driven prompt injection
  that targets the same page being viewed. For maintainers driving
  doc cleanups (the primary use case), this is the right trade.
  Operators who want stricter posture can set
  `EPIMETHIAN_BATCH_REQUIRES_ELICITATION=true` to refuse soft-confirm
  fallback for batch authorisation.

  Reservation accounting is per-call atomic: validate decrements the
  counter and returns a `reservationId`; refund-on-pre-flight-failure
  is idempotent; post-dispatch failures keep the slot consumed (we
  can't prove the remote did not mutate, mirroring the
  `write-budget.ts` semantics). See `src/server/batch-tokens.ts` for
  the module and `plans/parallel-subagent-batch-confirmation.md` for
  the design plan.

  Plan / module / surface area:
  - New module `src/server/batch-tokens.ts` (mirrors
    `confirmation-tokens.ts` patterns: opaque-failure validate,
    rate-limited mint, FIFO eviction, TTL clamp, 5 ms validate
    floor for timing-side-channel resistance).
  - New tool `authorise_destructive_writes` (registered in
    `index.ts`).
  - New optional `batch_token` field on `update_page`,
    `update_page_section`, `update_page_sections`, `delete_page`.
  - Batch and confirmation-token mint budgets are independent — they
    represent different threat models (1-to-N vs. 1-to-1 user
    approval) and don't share counters.
  - Independent rate-limit env var: `EPIMETHIAN_BATCH_MINT_LIMIT`
    (default 25 mints / 15 min; "0" disables).
  - 37 unit tests in `batch-tokens.test.ts` + 8 integration tests in
    `batch-confirmation.integration.test.ts`.

## [6.7.2] - 2026-05-07 - token-in-text default-on

### Changed

- **`EPIMETHIAN_TOKEN_IN_TEXT` is now default-on**; the soft-confirm
  result text appends a `[FALLBACK] Full token: <token>` line by
  default. This matches the configuration `install-agent.md` already
  instructs Claude Code users to set; making it the default closes
  the under-configured-install gap.

### Added

- **`EPIMETHIAN_HIDE_TOKEN_IN_TEXT=true`** — explicit opt-out for
  clients that reliably forward `structuredContent` to the agent and
  want to keep the token out of the transcript on principle (the
  security choice v6.6.0 originally optimised for).
- **`EPIMETHIAN_TOKEN_IN_TEXT=false`** — legacy spelling for the same
  opt-out, honoured for back-compat with v6.6.x configs that pinned
  the env var to a disabled value.

## [6.7.1] - 2026-05-01 - internal cleanup

### Changed

- Internal repository housekeeping. No functional changes; bundled output
  (`dist/cli/index.js`) is identical in observable behaviour to 6.7.0.

## [6.7.0] - 2026-04-30 - panel directives (:info / :note / :warning / :tip / :success)

### Added

- **Panel directives in markdown:** `:info[...]`, `:note[...]`, `:warning[...]`,
  `:tip[...]`, `:success[...]` now render to the corresponding Confluence
  `<ac:structured-macro>` panel macros. The label accepts inline markdown
  (bold, italic, code, links — including one level of `[link](url)`) and an
  optional `{title="..."}` attribute renders as the panel title. The directive
  must sit on its own paragraph; the surrounding `<p>` wrapper is stripped
  automatically. For multi-paragraph or list-containing bodies, continue to use
  the GitHub-alert blockquote form (`> [!WARNING] …`).

### Fixed

- **`:info[...]` and friends were silently passed through as literal text** by
  every markdown→storage path. Tool descriptions across `create_page`,
  `update_page`, `update_page_section`, `prepend_to_page`, `append_to_page`,
  and `restore` claimed `:info[content]` was supported, but the converter
  regex only matched `status|mention|date|emoji|jira|anchor`, so the directive
  was preserved verbatim and rendered as `:info[…]` text in Confluence. The
  directive parser is now extended to the five panel macros and the regex
  tolerates one level of nested `[...]` in the label, so `[link](url)` works
  inside panel bodies.

## [6.6.3] - 2026-04-30 - hotfix: outputSchema must be z.object (not z.discriminatedUnion)

### Fixed

- **Successful destructive writes no longer surface a `_zod` error**.
  v6.6.2 declared `outputSchema` as a `z.discriminatedUnion(...)` for
  the five mutating tools. The MCP SDK's `validateToolOutput` (run
  after every successful tool handler) calls
  `normalizeObjectSchema(tool.outputSchema)` which, for Zod 3 schemas,
  checks `schema.shape !== undefined`. Discriminated unions have no
  `.shape` (only `.options` and `.discriminator`), so normalize
  returned `undefined` and the SDK then called
  `safeParseAsync(undefined, …)` → `Cannot read properties of
  undefined (reading '_zod')`. **The throw fires AFTER the Confluence
  write committed**, so the agent saw a "failed" call result while
  the page was already mutated — a data-integrity hazard.

  v6.6.3 swaps the discriminated unions for `z.object(...)` supersets
  that accept either arm. The schemas now expose a `.shape` property
  and the SDK's normalize-then-parse path completes cleanly.

  The internal strict-arm schemas (`writeSuccessArm`,
  `deleteSuccessArm`, `confirmationRequiredArm`) are unchanged —
  tests still use them to pin emission shape and the discriminator-
  mismatch invariants.

### Tests

10 new regression-net tests in `output-schema.test.ts` that probe
the SDK's exact `normalizeObjectSchema` check inline. Any future
regression that swaps the schemas back to a non-`.shape` form
(discriminated union, raw union, intersection) trips these tests in
milliseconds. See
`doc/design/investigations/investigate-v6.6.2-regression-and-coverage-gaps.md`
for the full root-cause analysis and process retrospective.

Net test delta vs v6.6.2: +10 (1894 → 1904 passing, 1 skipped, 5
todo, 62 test files).

### Investigation

`doc/design/investigations/investigate-v6.6.2-regression-and-coverage-gaps.md`
(2026-04-30) — root-cause analysis of three consecutive patches
(v6.6.0 → v6.6.1 → v6.6.2) each shipping a runtime regression caught
only post-publish, plus the test-coverage and pre-flight changes
that catch this class of bug going forward.

## [6.6.2] - 2026-04-30 - structured content surfacing

### Fixed

- **Soft-confirmation round-trip works in spec-compliant clients.**
  v6.6.0's design returns the full `confirm_token` in
  `structuredContent.confirm_token`, never in `content` text. But
  epimethian's mutating tools never declared an `outputSchema`,
  and per the MCP spec clients are obliged to forward
  `structuredContent` to the agent only when one is declared.
  Without it, most clients (verified: Claude Code in our smoke
  test; OpenCode via Vercel AI SDK without outputSchema) dropped
  the field. v6.6.2 declares `outputSchema` on `update_page`,
  `update_page_section`, `append_to_page`, `prepend_to_page`,
  and `delete_page`. Spec-compliant clients now MUST forward the
  structured payload to the agent.
- All five tools now also emit a `kind: "written"` /
  `"deleted"` structured payload on success — agents can parse
  `new_version`, `body_bytes_after`, etc. without string-matching
  the human-readable text.

### Added

- **`EPIMETHIAN_TOKEN_IN_TEXT=true`** — opt-in fallback for clients
  that ignore `outputSchema` declarations or drop `content` blocks
  when structured content is present (Claude Code issues #15412,
  #9962, #39976). When set, the soft-confirm `content` text appends
  a `[FALLBACK] Full token (EPIMETHIAN_TOKEN_IN_TEXT=true): ...`
  line. The structured payload is unchanged — the env var is
  strictly additive. Trade-off: token now visible in agent
  transcripts (the security choice v6.6.0 explicitly avoided), so
  use only when needed.

### Changed

- Soft-confirm `structuredContent` field names are now snake_case
  (`confirm_token`, `audit_id`, `expires_at`, `page_id`,
  `deletion_summary`, `human_summary`) and discriminated by
  `kind: "confirmation_required"`. Agents that consumed the
  v6.6.0 keys (which were already snake_case for `confirm_token`
  but inconsistent for others) need a small key-name update —
  check the new outputSchema declaration in
  `src/server/output-schema.ts`.

### Tests

Net test delta vs v6.6.1: +43 (1851 → 1894 passing, 1 skipped, 5
todo, 62 test files). New coverage:

- 11 unit tests in `src/server/output-schema.test.ts` pinning
  the discriminated-union shape (each arm's positive cases,
  discriminator-mismatch rejection, success-arm-vs-confirm-arm
  isolation).
- 11 integration tests in
  `src/server/output-schema-conformance.integration.test.ts`
  asserting the emitted `structuredContent` validates against
  the declared `outputSchema` for every mutating tool, both on
  the success path and when the soft-confirm gate fires.
- 9 unit tests in `elicitation.test.ts` for
  `EPIMETHIAN_TOKEN_IN_TEXT` (default off, exact `"true"`-only
  activation, additive — never replaces the structured payload,
  audit ID and expiry remain visible).
- Updated `safe-write.test.ts` Section G assertions for the new
  snake_case keys and `kind: "confirmation_required"`
  discriminator.

### Investigation

See `doc/design/investigations/investigate-claude-code-structured-content-surfacing.md`
for the root-cause analysis (MCP spec interpretation, per-client
behaviour matrix).

## [6.6.1] - 2026-04-30 - Claude Code silent-decline + version schema fixes

### Fixed

- **Claude Code VS Code extension silent-decline.** The extension advertises
  `capabilities.elicitation = {}` during the MCP handshake but the agent SDK
  transport returns `{action: "decline"}` immediately when no `onElicitation`
  callback is registered. v6.6.0's soft-elicitation path was gated on
  `!clientSupportsElicitation(server)`, so it never fired for this case. v6.6.1
  detects fast declines (default <50 ms — well below human reaction time) and
  routes the call through the existing soft-confirmation token path,
  restoring v6.6.0's intended user experience. `EPIMETHIAN_BYPASS_ELICITATION`
  is no longer required as a workaround for affected clients.

- **`version` field accepts string-encoded positive integers.** The schema
  on `update_page`, `update_page_section`, `append_to_page`,
  `prepend_to_page`, and `delete_page` is now `z.union([…coerce…, "current"])`.
  Workaround for an LM serialisation quirk in tagged unions with a string-literal
  alternative — `"6"` is occasionally emitted instead of `6`. Coercion is narrow:
  `^\d+$` only. `"6.0"`, `"-6"`, `" 6 "`, `""`, and `0` still reject.

### Added

- **`EPIMETHIAN_TREAT_ELICITATION_AS_UNSUPPORTED=true`** — deterministic
  counterpart to the auto-detection. Use this if your client is known to lie
  about elicitation and you want to skip the first-call probe. Distinct from
  `EPIMETHIAN_BYPASS_ELICITATION` (which skips the gate entirely): this env
  var keeps the soft-confirmation token gate in force.
- **`EPIMETHIAN_FAST_DECLINE_THRESHOLD_MS=<10..5000>`** — tune the
  auto-detection threshold (default 50 ms) for slow CI links.
- **`EPIMETHIAN_DISABLE_FAST_DECLINE_DETECTION=true`** — total off-switch
  for the auto-detection. Restores exactly v6.6.0 behaviour.

### Security

The fast-decline path mints tokens via the same `mintToken` call used by the
existing soft-elicitation flow; all v6.6.0 token guarantees (single-use, TTL,
5-field binding, rate ceiling, no exfil channel) apply. The threshold is
clamped to `[10, 5000]` to prevent both unintended bypasses (very high values
turning real declines into soft-confirms) and dead-zone misconfiguration
(very low values that never trigger). The "client is faking elicitation" flag
is per-`McpServer` instance via `WeakMap`, so multi-tenant host processes
cannot cross-contaminate sessions. `EPIMETHIAN_BYPASS_ELICITATION`'s
precedence is unchanged: row 1 still wins.

### Tests

Net test delta vs v6.6.0: +36 (1815 → 1851 passing, 1 skipped, 5 todo,
60 test files). New coverage:

- 18 unit tests in `elicitation.test.ts` covering the
  `effectiveSupportsElicitation` helper, the WeakMap-backed faking
  flag, threshold clamping, sticky-flag semantics, per-server
  isolation, and the `DISABLE_FAST_DECLINE_DETECTION` off-switch.
- 12 unit tests in the new `src/server/version-schema.test.ts`
  pinning the strict-positive-integer regex (rejects empty,
  whitespace, decimals, signs; accepts `"6"`, `"007"`, `"current"`).
- 4 integration tests in `soft-elicitation.integration.test.ts`
  exercising the end-to-end Claude Code interop scenarios (fast
  decline retried via soft-confirm, slow decline still
  USER_DECLINED, env-var deterministic routing, sticky flag across
  tools).
- 1 pre-existing decline test updated with a 100 ms response delay
  to stay above the fast-decline threshold (matches the new
  contract: instant declines are now treated as faking-client
  signals, not real user intent).

## [6.6.0] - 2026-04-29 - soft elicitation for clients without in-protocol confirmation (OpenCode, phase 2 of 2)

Phase 2 of the OpenCode-compatibility work specified in
`plans/opencode-compatibility-implementation.md`. Closes the gap that
left elicitation-less clients (OpenCode, Cursor / Windsurf / Zed in
some configurations, custom in-house hosts) unable to use destructive
write tools without setting `EPIMETHIAN_ALLOW_UNGATED_WRITES=true` —
which removed the human confirmation entirely.

### Added — soft elicitation

When the connecting MCP client does not advertise the `elicitation`
capability AND none of the legacy bypass / disable env vars are set,
epimethian-mcp now returns a structured `SOFT_CONFIRMATION_REQUIRED`
tool result containing a single-use confirmation token. The agent
asks the user via its normal chat surface and re-calls the tool with
`confirm_token` from the result. The token is bound to the exact
diff, page version, tenant cloudId, and tool — so a token cannot
replay across pages, tenants, tools, or after the page advances.

The trade-off compared to in-protocol elicitation: the prompt goes
through the agent's chat surface instead of a dedicated UI channel.
The compensating controls — token binding, single-use semantics,
TTL, sibling-invalidation on competing writes, mint-rate ceiling,
audit log — are designed to make agent-mediated confirmation as
trustworthy as the in-protocol path.

### Token security model

- **Single-use:** a successful retry consumes the token. Replay
  returns `CONFIRMATION_TOKEN_INVALID`.
- **5-minute TTL** by default; clamped to `[60_000, 900_000]` ms via
  `EPIMETHIAN_SOFT_CONFIRM_TTL_MS`.
- **5-field binding:** `{tool, cloudId, pageId, pageVersion, diffHash}`.
  Mismatch on any field → invalid. The `cloudId` field protects
  against a multi-tenant replay vector where a token minted for
  tenant A is presented after the server is reconfigured for tenant B.
- **Validate-time sibling-invalidation:** on a successful validate,
  every other outstanding token for the same `{cloudId, pageId}` is
  invalidated atomically before the validate returns `"ok"`. Closes
  the concurrent-retries TOCTOU window.
- **Defense-in-depth:** `safeSubmitPage` also calls
  `invalidateForPage` on the post-PUT success path for any write that
  reached Confluence, even if it didn't go through the soft path.
- **Single external error code** (`CONFIRMATION_TOKEN_INVALID`)
  collapses the `unknown` / `expired` / `stale` / `mismatch` outcomes
  into one bucket, preventing a token-state oracle. The specific
  reason flows only into the `onValidate` audit hook.
- **5 ms minimum response-time floor** on `validateToken` regardless
  of outcome, removing the timing side-channel that would otherwise
  distinguish hit / miss paths.
- **`MAX_OUTSTANDING_TOKENS = 50`** (FIFO-evict) and
  **`MAX_MINTS_PER_15_MIN = 100`** (overridable via
  `EPIMETHIAN_SOFT_CONFIRM_MINT_LIMIT`; "0" disables) bound abuse and
  memory use.
- **Tokens never appear** in stderr, mutation log, telemetry, or any
  tool-result `text` field — only in `structuredContent.confirm_token`.
  The visible message shows only the last 8 chars; correlation in
  the audit log is via a per-mint UUID `auditId`.
- **`humanSummary` in the tool result is derived solely from
  `DeletionSummary` numeric counts** — never interpolates page
  content. Closes the prompt-injection exfil channel that an
  attacker who plants malicious storage XML would otherwise have.
- **Process-local in-memory store.** A server restart invalidates
  every outstanding token. Operators running multiple MCP server
  processes for one tenant simultaneously (load-balanced fleets)
  will see retries fail; pin a single process per agent / per IDE
  window, or fall back to `EPIMETHIAN_ALLOW_UNGATED_WRITES`.

### Trigger precedence (binding order)

`gateOperation` evaluates in this order; first matching branch wins:

1. `EPIMETHIAN_BYPASS_ELICITATION=true` → bypass (existing — for
   clients that fake elicitation support).
2. `EPIMETHIAN_ALLOW_UNGATED_WRITES=true` AND client lacks
   elicitation → bypass (existing operator opt-out).
3. `EPIMETHIAN_DISABLE_SOFT_CONFIRM=true` AND client lacks
   elicitation → throw `ELICITATION_REQUIRED_BUT_UNAVAILABLE`
   (NEW: legacy-mode opt-out for users who explicitly want the
   v6.5.0 behaviour).
4. Client lacks elicitation AND all four soft-mode fields are
   present → mint token, throw `SOFT_CONFIRMATION_REQUIRED`
   (NEW: the soft-elicitation path).
5. Client lacks elicitation AND any required soft-mode field is
   missing → throw `ELICITATION_REQUIRED_BUT_UNAVAILABLE`
   (fail-closed — refuse rather than silently bypass).
6. Client supports elicitation → real elicitation request
   (existing).

A startup-time warning fires the first time `gateOperation` runs
with `BYPASS_ELICITATION=true` against a client that does NOT
advertise elicitation — that combination is the most common
misconfiguration (BYPASS is meant for fake-advertise clients, not
the don't-advertise case).

### Other added

- **`confirm_token` parameter** on the seven gated write tools
  (`update_page`, `update_page_section`, `update_page_sections`,
  `delete_page`, `revert_page`, `prepend_to_page`, `append_to_page`).
  The handler preamble is shared via a new helper
  `maybeConsumeConfirmToken` exported from `safe-write.ts`.
- **`SoftConfirmationRequiredError`** class in `elicitation.ts`,
  carrying token, auditId, expiresAt, humanSummary, retryHint, pageId.
- **`onMint` / `onValidate` audit hooks** in
  `confirmation-tokens.ts`. Write-only — there is no public
  introspection API. Audit metadata flows into the existing
  mutation log via these hooks.
- **`computeDiffHash(canonicalStorageXml, pageVersion)`** — SHA-256
  hex helper shared between the gate and the handler preamble.
- **`renderDeletionSummary(s: DeletionSummary)`** — pure function
  that builds the `humanSummary` from numeric counts only. Reused
  in both the soft-mode error and the existing live-elicitation
  prompt.
- **install-agent.md "Soft confirmation" section** — explains the
  protocol to agents (the result shape, the 5-step action checklist,
  the four operator opt-out env vars, and the multi-process
  limitation).
- **`EPIMETHIAN_DISABLE_SOFT_CONFIRM`**, **`EPIMETHIAN_SOFT_CONFIRM_TTL_MS`**,
  and **`EPIMETHIAN_SOFT_CONFIRM_MINT_LIMIT`** environment variables.

### Changed

- **Tool descriptions on the seven gated tools** updated from the
  v6.5.0 wording to the v6.6.0 wording, which now references the
  soft-elicitation protocol explicitly. v6.5.0's "set
  `EPIMETHIAN_ALLOW_UNGATED_WRITES=true`" advice is gone — soft
  elicitation supersedes it.

### Internal

- New `src/server/confirmation-tokens.ts` (430 lines) and
  `src/server/confirmation-tokens.test.ts` (24 unit tests; 98.75%
  line / 93.05% branch coverage; threshold tightened to ≥ 90% in
  `vitest.config.ts`).
- New `src/server/soft-elicitation.integration.test.ts` (18 real
  tests + 5 it.todo placeholders covering the §5.9 scenario list).
- 32-cell precedence matrix test in `elicitation.test.ts`.
- Per-file coverage thresholds added for both new modules.

Net test delta vs v6.5.0: +99 (1716 → 1815 passing, 1 skipped, 5 todo,
59 test files). 26 pre-existing tsc errors (one new top-level-await
in elicitation.test.ts mirroring the existing pattern; not impacting
build or runtime).

## [6.5.0] - 2026-04-29 - per-client setup CLI + tool-description awareness (OpenCode prep, phase 1 of 2)

First half of the OpenCode-compatibility work specified in
`plans/opencode-compatibility-implementation.md` and analysed in
`doc/design/investigations/investigate-opencode-compatibility.md`.
Pure additive: existing setup flow unchanged; existing tool
descriptions extended.

### Added

- **`epimethian-mcp setup --client <id>`** — after credential save, the
  setup CLI prints a ready-to-paste config snippet for the user's MCP
  host. Supported IDs: `claude-code`, `claude-desktop`,
  `claude-code-vscode`, `cursor`, `windsurf`, `zed`, `opencode`. Each
  template substitutes `{{PROFILE}}` (from `--profile`) and `{{BIN}}`
  (resolved from `process.argv[1]` or `which epimethian-mcp`). The
  OpenCode entry uses the `mcp` block shape with `type: "local"` and
  `environment` (not `mcpServers`/`env`), and includes a warning that
  `EPIMETHIAN_ALLOW_UNGATED_WRITES=true` is required for destructive
  operations until v6.6.0 ships soft elicitation. The Claude Code VS
  Code extension entry warns about the v2.1.123-and-earlier
  fake-elicitation bug and points at `EPIMETHIAN_BYPASS_ELICITATION`.
  Without `--client`, the CLI prints all known snippets in sequence
  (preserves the previous "show me everything" behaviour).
- **New module `src/cli/client-configs.ts`** with the seven config
  templates and the `renderConfigSnippet` / `knownClientIds` helpers,
  per the §3.1 frozen contract in the implementation plan.
- **Tool-description awareness on the seven gated tools** (`update_page`,
  `update_page_section`, `update_page_sections`, `delete_page`,
  `revert_page`, `prepend_to_page`, `append_to_page`). Appended
  sentence: *"If your MCP client does not support in-protocol
  confirmation, destructive flag use will be mediated through your
  agent's normal chat surface in v6.6.0+. In v6.5.0 and earlier, set
  `EPIMETHIAN_ALLOW_UNGATED_WRITES=true` to proceed without the
  confirmation prompt — but you (the agent) MUST still ask the user
  before invoking this tool with destructive flags."* This frontloads
  the responsibility model so that an agent encountering an
  elicitation-less client doesn't silently bypass the gate.
- **install-agent.md Step 4** now points first at
  `epimethian-mcp setup --client <id>` for getting the right config
  snippet, with the existing hand-typed `.mcp.json` and
  `opencode.json` examples retained as fallback.

### Internal

- New tests in `src/cli/client-configs.test.ts` (16 tests, snapshot
  per client + substitution + error case + structural checks) and
  extended `src/cli/setup.test.ts` (4 new tests for `--client`
  handling).
- Coverage on `src/cli/client-configs.ts`: 100%.

## [6.4.1] - 2026-04-29 - escape hatch for clients that fake elicitation support

### Added

- **`EPIMETHIAN_BYPASS_ELICITATION=true` env var.** Unconditionally skips
  the elicitation gate, even when the client claims to support
  elicitation. Distinct from `EPIMETHIAN_ALLOW_UNGATED_WRITES`, which
  only fires when `clientSupportsElicitation()` returns false.

  Why this exists: the Claude Code VS Code extension (≤ 2.1.123)
  advertises `capabilities.elicitation = {}` during the MCP handshake
  via its native CLI subprocess, but the extension layer never
  registers an `onElicitation` callback with the agent SDK. The agent
  SDK transport returns `{action: "decline"}` when no handler is
  registered, so every elicitation request is silently rejected without
  ever surfacing a UI prompt. From the server's side this looks
  identical to the user clicking "decline" — the existing
  `EPIMETHIAN_ALLOW_UNGATED_WRITES` opt-out doesn't help because the
  unsupported-client branch is never reached.

  Set `EPIMETHIAN_BYPASS_ELICITATION=true` only when you've confirmed
  your client is affected by this kind of bug. The harness's allow-list
  is still in force, so this isn't "no permission check" — it's "skip
  the in-protocol confirmation that nobody can answer."

## [6.4.0] - 2026-04-28 - UX feedback: new tool surface (batch 3 of 3)

Final batch from `plans/ux-feedback-confluence-tree-build.md`. Adds two
new ways to update a page that don't require resending the full content
of every section.

### Added

- **`update_page_sections` (plural)** (§4) — atomic multi-section update
  in a single version bump. Input is a list of `{section, body}` pairs;
  the server splices each section against the *original* page (not the
  cumulative-edited state) and submits one merged document. Either every
  section applies or none do — if any heading is missing, ambiguous, or
  duplicated in the input list, the entire call is rejected and the
  page is left unchanged. The aggregated `confirm_deletions` gate fires
  once on the cross-section total, so a caller cannot bypass the gate
  by spreading deletions across many sections.

  When was this needed? The original feedback session did 18 section
  updates across 4 waves of the same page, each wave waiting on the
  previous version. With `update_page_sections`, the same workflow
  collapses to 4 calls (one per page) and 4 version bumps, not 18.
- **`find_replace` mode for `update_page_section`** (§4b) — instead of
  resending the full section body, callers can pass an array of
  `{find, replace}` pairs that apply literal-string substitutions
  inside the section. The cross-link-pass workflow from the feedback
  session — `**1. Overview**` → `**[1. Overview](confluence://...)**` —
  is now a 50-byte input rather than the section's full body. Pairs
  are applied in input order; each subsequent `find` runs against the
  partially-substituted body, so chained substitutions work.

  Schema enforces *exactly one* of `body` or `find_replace`. Missing
  find strings cause a structured rejection with the missing string
  named — no silent no-op. Replacement strings can themselves contain
  Confluence storage syntax (caller's responsibility).

### Macro-safety guard

The find/replace pipeline tokenises the section body using the existing
converter tokeniser before applying substitutions, so each
`<ac:link>` / `<ac:structured-macro>` / `<ri:page>` element is replaced
by an opaque placeholder for the duration of the rewrite. Substitutions
*cannot* match inside attribute values or CDATA bodies — only on text
that exists outside any macro boundary. The `D2-4` test pins this:
`find_replace: [{find: "X", replace: "Y"}]` against a page containing an
`<ac:link>` whose `ri:page` content-title is "X" and whose CDATA body is
"X" leaves both intact while still rewriting "X here" in the surrounding
text.

### Internal

- New helper `safePrepareMultiSectionBody()` in `safe-write.ts`. Locates
  every section against the original storage XML, sorts splice ranges
  in descending byte order so earlier splices never invalidate later
  offsets, and returns either `{ finalStorage, perSectionResults,
  aggregatedDeletedTokens, aggregatedRegeneratedTokens }` or throws
  `MultiSectionError` listing every per-section failure in one error
  (so the caller sees all problems in one round-trip, not just the
  first).
- New helper `findReplaceInSection()` in `safe-write.ts`. Tokenises the
  section body, applies substitutions on the placeholder-bearing
  canonical form using `split(find).join(replace)` (no regex, fully
  literal), then restores the sidecar verbatim.
- `install-agent.md` tool-count table updated to 35.

### Test cleanup

Removed unused `mockResolvedValueOnce` calls from the `D2-5` and
`D2-6` schema-rejection tests — the rejection runs before any HTTP
call, and queueing values that are never consumed leaks into later
tests' mock state. (Found while reconciling 23 spurious "D1 already
broken" failures during integration; the queued values were poisoning
the next 7 D1 success-path tests.)

## [6.3.0] - 2026-04-28 - UX feedback: behaviour changes (batch 2 of 3)

Second batch of fixes from the live-session UX feedback. Each change has
a defensive default so existing callers see identical behaviour.

### Added

- **`version: "current"` accepted by `update_page`, `update_page_section`,
  `prepend_to_page`, `append_to_page`** (§5). When passed, the handler
  fetches the latest version internally and submits the update against
  it — saves the caller a `get_page` round-trip after `create_page`'s
  invisible post-processing churn. This is a "skip the read" shortcut,
  NOT a conflict-resolution strategy: a concurrent write from another
  user still produces a `409` and is propagated unchanged. `delete_page`
  and `revert_page` deliberately remain numeric-only — those tools rely
  on optimistic locking as a guard against destroying someone else's
  work, and accepting `"current"` would defeat that guard. Default
  remains a positive integer; `"current"` is opt-in.
- **`ConfluenceConflictError.currentVersion` populated when available**
  (§5). On 409 from `update_page` / `delete_page`, the server's response
  body is parsed (best-effort regex over `errors[]`, `detail`, `message`)
  to extract the page's current version. If the body is opaque, a
  follow-up `getPage` fills it in. Callers can retry without needing a
  separate `get_page` round-trip — the new version is in
  `error.currentVersion` and in the error message text.
- **`create_page({ wait_for_post_processing: true })`** (§5). Optional
  flag (default `false`) that polls the page version every 250 ms up to
  3 s and returns when two consecutive reads agree. Addresses the
  original "version: 1 returned, but page silently advanced to v4 by
  the time you call update_page" pain point WITHOUT introducing the
  concurrency hazard of `version: "current"`. Recommended when the next
  operation will be an update.
- **Byte-equivalent macro suppression for `confirm_deletions`** (§2),
  behind a feature flag. The deletion-tracking pipeline now classifies
  every token-deletion + token-creation pair: if the pair canonicalises
  to byte-equal XML (same `<ac:link>` target + display + anchor; same
  `<ac:structured-macro>` name + sorted parameters + CDATA body; etc.)
  it is recorded as `regenerated` rather than `deleted`. Only `deleted`
  entries reach the `confirm_deletions` gate. Set
  `EPIMETHIAN_SUPPRESS_EQUIVALENT_DELETIONS=true` to opt in for one
  release; default for 6.3.0 is OFF (existing strict behaviour). The
  canonicaliser is strict by default — anything it cannot interpret is
  treated as non-equivalent (gate fires). Every `regenerated` pair is
  logged to the mutation log with `{ oldId, newId, kind }` for
  postmortem.
- **Deletion summary in elicitation prompts** (§6). When the
  `confirm_deletions` gate fires, the elicitation prompt now reads
  *"This update will remove 1 TOC macro and 8 link macros that the new
  markdown does not regenerate. Proceed?"* instead of just naming the
  flag. Categories with zero count are omitted; pluralisation is
  correct. Implemented by computing a structured `DeletionSummary`
  from the (post-suppression) `deletedTokens` set before the gate
  fires; the diff plan computation is pure, so this adds no extra
  write traffic.
- **`SOURCE_POLICY_BLOCKED` error code** (§6). When `validateSource`
  rejects a destructive flag before elicitation can run, the error
  now carries this distinct code with an explicit message:
  *"...blocked by source policy: source=chained_tool_output, but
  tool-chained outputs cannot authorise content deletion. Confirm
  interactively or rephrase request."*. Replaces the older generic
  `DESTRUCTIVE_FLAG_FROM_TOOL_OUTPUT` / `SOURCE_REQUIRED` codes for
  these cases. Lets an LLM caller distinguish "user said no" from
  "source policy blocked you before the user even saw a prompt."

### Changed

- **`ConfluenceConflictError` message format**: now includes the current
  page version when known: *"Version conflict: page X is at version N;
  you sent version M. Call get_page to fetch the latest content..."*
  (Was: a generic message asking the caller to re-read.)

### Internal

- New helper `partitionByEquivalence()` and `safe-write-canonicaliser.ts`
  module backing the byte-equivalent suppression. CDATA-aware: handles
  `<ac:plain-text-link-body><![CDATA[...]]>` correctly via byte-offset
  masking (node-html-parser has no native CDATA support).
- `create_page` post-processing wait uses `Date.now()`-based budgeting
  so vitest fake timers can advance deterministically; transient
  `getPage` failures during polling are swallowed (worst case: return
  the initial version).

## [6.2.3] - 2026-04-28 - UX patch: live-session feedback (batch 1 of 3)

First batch of fixes from the 12-page-tree build session (see
`plans/ux-feedback-confluence-tree-build.md`). All changes are additive or
message-only; no behaviour change for existing callers.

### Added

- **HTML-entity decode in `extractHeadings`** (§8). Stored heading text
  containing `&uuml;`, `&amp;`, numeric entities, etc. is now decoded
  before being returned by `headings_only` mode. Callers no longer need
  to manually decode entities to use the output as a `section` parameter.
- **Tolerant section matcher in `findHeadingInTree`** (§3). When the
  exact match fails, the matcher retries with leading auto-numbering
  prefixes (`1.2. `) stripped from both sides. Plain `"Lesereihenfolge"`
  now resolves against stored `"1.2. Lesereihenfolge"`. If multiple
  headings match the stripped form, the matcher throws a structured
  ambiguity error instead of silently picking the first — strict by
  default. The fallback only fires when exact match yields zero hits.
- **`extractHeadings` no longer doubles auto-number prefixes.** When the
  synthetic outline counter matches the prefix already present in the
  stored heading text, the synthetic prefix is dropped. Output is
  one number per line, not two.
- **Auto-numbering note in `get_page`, `update_page_section`, and
  `create_page` tool descriptions** (§9). Three sentences total; tells
  callers that auto-numbered spaces store the prefix in the heading,
  and that page version may advance silently after `create_page` while
  post-processing renders the TOC.
- **`add_drawio_diagram` returns attachment + macro IDs** (§10). The
  return string now includes `(attachment ID: …, macro ID: …)` so a
  follow-up "remove or replace this diagram" call can target the
  specific macro programmatically.
- **Heading round-trip fuzz test** (§7). New test
  `src/server/converter/heading-roundtrip.test.ts` round-trips heading
  text containing semicolons, German umlauts, em-dashes, German quotes,
  parentheses, and ampersands through markdown→storage→`extractHeadings`.
  All seven inputs round-trip cleanly — the converter is innocent. The
  reported `"TL;DR für die GF"` truncation is a server-side
  post-processing bug in auto-numbered Confluence spaces; the test
  documents this as a skipped diagnostic with Confluence flagged as the
  suspect.
- **`elicitation_response` source value** (§10). New fourth value in
  `sourceSchema`, treated identically to `user_request` in the policy
  table. Lets future callers distinguish a literal user prompt from a
  user's elicitation answer for forensics/audit.
- **Write-budget UX overhaul** (§11):
  - Defaults raised: session 100→250, rolling 25→75 per 15 min. Catches
    runaway loops while accommodating realistic multi-page documentation
    builds (~60 writes per session).
  - Env var renamed: `EPIMETHIAN_WRITE_BUDGET_HOURLY` →
    `EPIMETHIAN_WRITE_BUDGET_ROLLING` (the window is 15 min, not 60).
    Old name is a deprecated alias; removal scheduled for 7.0.0. When
    the deprecated name is in use, the first write per process attaches
    a warning to the tool result instructing the agent to tell the user
    to update their MCP config.
  - `WriteBudgetExceededError` message rewritten with four sections:
    count/scope, *why this exists* (runaway-agent guard, not a Confluence
    rate limit), *what to tell the user*, and *how to raise or disable
    the cap* (config snippet + restart note + ROLLING/HOURLY rename hint).
  - New "Write budget" section in `install-agent.md` so an agent that
    hits the limit can give the user a clear explanation in the user's
    own context, instead of dumping the raw error.

### Changed

- **Elicitation error codes split** (§1). The single
  `USER_DENIED_GATED_OPERATION` is replaced by three more specific codes:
  `USER_DECLINED` (action=decline), `USER_CANCELLED` (action=cancel),
  and `NO_USER_RESPONSE` (timeout, transport error, unknown action).
  `ELICITATION_UNSUPPORTED` is renamed `ELICITATION_REQUIRED_BUT_UNAVAILABLE`
  with an actionable hint pointing at `update_page_section` as a
  workaround. An LLM caller can now distinguish active denial from
  "client doesn't support elicitation" or "elicitation timed out" — all
  three previously surfaced as "user declined".
- **`AI-edited` badge update retries on 409** (§10). `setContentState`
  now retries up to 2 times with a 200 ms backoff on `409 Conflict`,
  matching the existing pattern in `resolveComment`. The retry lives
  inside `setContentState`; `markPageUnverified` is a thin wrapper that
  converts the final outcome into a tool-result warning.

### Fixed

(none — this release is the first wave of the UX-feedback fixes; the
original report's behaviour-changing fixes ship in 6.3.0.)

## [6.2.2] - 2026-04-24 - badge locale follows tenant, not MCP process

### Fixed

- **`markPageUnverified` badge label now follows the Confluence site's default
  language instead of the MCP process's system locale.** The v6.1.0 resolver
  fell back to `Intl.DateTimeFormat().resolvedOptions().locale`, which reads
  `LANG` / OS locale on the machine running the MCP — meaningless for a
  server-stored badge shown to every viewer of the page. A user whose
  browser was English would see `"KI-bearbeitet"` if their MCP happened to
  run on a German-locale machine. The resolver now probes
  `GET /wiki/rest/api/settings/systemInfo` once per tenant (cached for the
  process lifetime) and uses `defaultLocale` from that response. Explicit
  `unverifiedStatusLocale` / `CONFLUENCE_UNVERIFIED_STATUS_LOCALE` overrides
  still take precedence; the final fallback is now `"en"` (not the process
  locale). Probe failures (missing `read:confluence-settings` scope, network
  errors, malformed payload) silently fall back to `"en"` — never throw.

  New resolution order: profile → env → Confluence site default → `"en"`.

## [6.2.1] - 2026-04-23 - bugfix: CDATA-aware section splicing

### Fixed

- **`update_page_section` no longer corrupts code macros whose body contains
  angle-bracketed text.** When a section (or any part of the page) contained
  a code macro with `<![CDATA[...]]>` wrapping content like
  `` `<resource>.<access_mode>` ``, running `update_page_section` on the page
  would:

  - strip the `<ac:plain-text-body>` wrapper off the code macro,
  - replace the CDATA body with just the non-angle-bracket fragments (e.g.
    `` `.` ``), losing the bracketed text entirely,
  - and, depending on where the macro lived, swallow subsequent sections into
    the orphaned close tag so that downstream headings disappeared from the
    page.

  The same failure mode also affected `extractSection` / `extractSectionBody`
  when the page had any CDATA-bearing macro anywhere in the source, because
  both functions round-tripped storage XML through `node-html-parser` (which
  has no CDATA handling — it parses `<![CDATA[<tag>]]>` as a nested `<tag>`
  element and loses the CDATA wrapper on re-serialisation).

  Fix: `extractSection`, `extractSectionBody`, and `replaceSection` now mask
  each CDATA block to an equal-length run of whitespace before parsing, use
  the parse result only to compute byte offsets, and splice against the
  original storage string. CDATA bodies — in both the preserved regions AND
  in the caller-supplied replacement — now survive byte-for-byte.

  Regression tests live in `confluence-client.test.ts` under
  "CDATA preservation across section operations (regression)".

## [6.2.0] - 2026-04-23 - tighter write-budget window (15 min)

### Changed

- **Rolling write-budget window shortened from 60 minutes to 15 minutes.** The
  per-scope cap is unchanged (still 25 writes by default), but the window it
  measures against is now a rolling 15-minute slice — four windows per hour
  instead of one. The old 60-minute window made sustained legitimate usage
  impractical for agents doing multi-step work against a page tree
  (re-authoring with cross-refs, tree setup with drawio diagrams, etc.):
  once the budget hit 25, the agent had to wait up to an hour before any
  further writes, even if the bursts were legitimate. The 15-minute window
  preserves the anti-burst guarantee (an attacker agent still can't issue
  more than 25 writes in any short window) while letting legitimate
  sustained work progress at a realistic cadence.

  Operator-visible changes:
  - Error message prefix is now "Rolling write budget exhausted" (was
    "Hourly write budget exhausted"), and the body correctly reports "in
    the last 15 min" rather than "in the last hour."
  - Env var name `EPIMETHIAN_WRITE_BUDGET_HOURLY` is **retained** for
    backward compatibility; it now governs the 15-minute rolling window.
  - Internal field names (`hourlyTimestamps`, `hourlyLimit`), the
    `WriteBudgetExceededError.scope === "hourly"` value, and the
    `writeBudget.hourly` observability getter also retain the legacy
    name. Call sites that branch on `scope === "hourly"` continue to
    work unchanged.

  To opt out of the new behaviour and keep a 60-minute effective window
  at the old ceiling, set `EPIMETHIAN_WRITE_BUDGET_HOURLY=6` — that
  approximates 25/hour at this window size. Setting `=0` still disables
  the cap entirely.

## [6.1.1] - 2026-04-23 - content-state parsing fix

### Fixed

- **fix(content-state): `getContentState` now correctly parses Confluence Cloud's
  wrapped response shape.** The v1 `/content/{id}/state` endpoint returns
  `{ "contentState": { "name": …, "color": … }, "lastUpdated": … }` — our parser
  was looking at `data.name` at the top level, which never matched. As a result,
  `get_page_status` reported "no status set" even when a status existed, and the
  v6.1.0 idempotency check in `markPageUnverified` always missed, causing a
  redundant `setContentState` call on every body edit. Set writes were never
  broken (those went through `setContentState`, which serialises a known body
  shape and just worked). The parser now unwraps `data.contentState` and
  accepts the older flat shape as a fallback. Regression tests added.

## [6.1.0] - 2026-04-23 - provenance badge + permission posture

### Added

- **feat(provenance): default "AI-edited" status badge on pages the MCP creates or edits.**
  Any page mutated by a body-modifying tool (`create_page`, `update_page`, `update_page_section`,
  `append_to_page`, `prepend_to_page`, `add_drawio_diagram`, `revert_page`) is automatically
  tagged with a yellow (#FFC400) "AI-edited" content-status badge after a successful write.
  The badge is a provenance / review-state signal: it appears as a colored pill in the Confluence
  page view and space index, and a human can clear it in one click after review. The badge is
  re-applied on every edit; an idempotent skip (locale-agnostic) prevents version spam on pages
  already carrying an equivalent badge. Design: [doc/design/13-unverified-status.md](doc/design/13-unverified-status.md).

  Configuration (all profile-scoped):

  | Key | Default | Purpose |
  |---|---|---|
  | `unverifiedStatus` | `true` | Master toggle; `false` disables the badge entirely. |
  | `unverifiedStatusLocale` | system locale → `en` | Badge label language (10 locales: en/fr/de/es/pt/it/nl/ja/zh/ko). |
  | `unverifiedStatusName` | *(unset)* | Full label override (≤20 chars). Bypasses locale lookup. |
  | `unverifiedStatusColor` | `#FFC400` | Color override (one of five Confluence palette values). |

  Env var equivalents: `CONFLUENCE_UNVERIFIED_STATUS=false`, `CONFLUENCE_UNVERIFIED_STATUS_LOCALE=<locale>`.

- **feat(permissions): read-only posture as a first-class profile setting with auto-detection.**
  Profile settings now accept a `posture` tri-state (`"read-only"` | `"read-write"` | `"detect"`)
  that replaces the previous binary `readOnly` flag. When posture is `"read-only"`, write tools
  are **not registered** at all — the agent's tool list is truthful. When posture is `"detect"`
  (the default), a lightweight startup probe infers write capability from the token and drives
  registration accordingly. Design: [doc/design/14-api-permission-handling.md](doc/design/14-api-permission-handling.md).

  Setup CLI (`epimethian-mcp setup`) now prompts for posture during profile creation, defaulting
  to read-only to nudge users toward the safer configuration.

- **feat(permissions): `check_permissions` tool — always registered, in every posture.**
  Reports configured posture, effective posture, probe result, token capability, and
  human-readable notes. Lets the agent self-diagnose before attempting writes. Also accessible
  via CLI: `epimethian-mcp permissions <profile>`.

  Payload shape:
  ```jsonc
  {
    "posture": { "effective": "read-only", "configured": "detect", "source": "probe" },
    "tokenCapability": { "authenticated": true, "writePages": false, … },
    "notes": [ "…" ]
  }
  ```

- **feat(errors): typed error subclasses with remediation-oriented messages.**
  `ConfluenceAuthError` (401), `ConfluencePermissionError` (403), and `ConfluenceNotFoundError`
  (404) are now thrown instead of the generic `ConfluenceApiError` for their respective status
  codes. Tool handlers map these to user-facing guidance:

  | Error | Message |
  |---|---|
  | `ConfluenceAuthError` | "Your Confluence API token is invalid or expired. Reauthenticate with `epimethian-mcp login <profile>`." |
  | `ConfluencePermissionError` | "Your token lacks permission for \<operation\> on \<resource\>. The operation was not performed." |
  | `ConfluenceNotFoundError` | "Resource not found. Confluence returns 'not found' when a token cannot see a resource due to restrictions — verify access." |

- **feat(comments): `get_comments` with `include_replies` returns partial results when some
  replies are inaccessible.** Reply fetches now use `Promise.allSettled`; a 403 on one reply
  thread no longer fails the entire tool call. The response includes per-comment error entries
  for inaccessible threads and a note: `"Note: N of M reply fetches failed — partial results shown."`

### Fixed

- **fix(governance): loud warnings when attribution label or provenance badge cannot be applied.**
  `ensureAttributionLabel` previously swallowed 403 errors silently, making the `epimethian-edited`
  provenance label unreliable with no user-visible signal. It now returns a structured warning that
  surfaces in the tool response:

  ```
  ✓ Page 12345 created.
  ⚠ Could not apply 'epimethian-edited' label (permission denied). Provenance label is missing for page 12345.
  ```

  Similarly, `markPageUnverified` (the new badge helper) surfaces a warning in the tool response
  when the content-state endpoint returns 403, rather than logging silently. The parent write call
  still succeeds in both cases.

### Deprecated

- **`readOnly: boolean` in profile settings.** The `readOnly` key remains supported as an alias —
  `readOnly: true` maps to `posture: "read-only"`, `readOnly: false` maps to `posture: "read-write"`.
  When both are set, `posture` wins. Users should migrate to the `posture` key directly; the alias
  may be removed in a future major release.

---

## [6.0.1] - 2026-04-23 - confluence:// content-id link fix

### Fixed

- **`confluence://CONTENT_ID` markdown links now produce a working
  hyperlink.** The `resolve_page_link` tool description has long
  advertised the bare-content-id form (e.g.
  `[text](confluence://918847500)`), but the converter only ever
  recognised the `confluence://SPACE_KEY/PAGE_TITLE` form and silently
  passed the bare-id form through to markdown-it, producing a literal
  `<a href="confluence://918847500">…</a>` — a dead link in the
  browser. The bare-id form is now rewritten to an absolute Confluence
  URL (`{base}/wiki/pages/viewpage.action?pageId={id}`) and rendered as
  a plain anchor, matching the B2 strategy already used for absolute
  internal URLs. The legacy `<ri:page ri:content-id="…"/>` storage
  shape is deliberately not emitted (it doesn't render anchor text on
  Confluence Cloud — see the comment on `rewriteConfluenceLinks`).
  - Throws `CONFLUENCE_LINK_NO_BASE_URL` if a bare-id link is
    encountered when no Confluence base URL is configured (the harness
    normally injects one).
  - Affected both write paths equally — using `replace_body: true` did
    not change the bug's surface area, despite earlier suspicion.

### Documentation

- **`resolve_page_link` description now documents both supported
  link forms** (`confluence://SPACE_KEY/PAGE_TITLE` preferred,
  `confluence://CONTENT_ID` supported) with the rendering trade-offs
  spelled out.

## [6.0.0] - 2026-04-23 - agent-safety hardening

Consolidates the findings from the 2026-04-23 agent-loop / mass-damage
investigation and the prompt-injection hardening investigation (see
`doc/design/investigations/`). Major version bump for two breaking
changes: `delete_page` now requires `version`, and `get_page` applies a
default `max_length`. See "Migration" at the bottom.

### Changed (breaking)

- **`delete_page` now requires a `version` parameter.** Mirrors
  `update_page`'s optimistic-concurrency check; a stale-context replay
  cannot delete a page someone else edited since you read it.
  - Existing behaviour restorable for one release via
    `EPIMETHIAN_LEGACY_DELETE_WITHOUT_VERSION=true` (emits a stderr
    warning on each call). Removed in the next minor release.
- **`get_page` / `get_page_by_title` now apply a default
  `max_length=50_000`.** Caps context-saturation attacks where a
  poisoned page floods the agent's context window. Callers who need the
  full body can pass `max_length: 0` as a sentinel for "no limit", or
  supply a larger explicit value. Responses include a
  `[truncated: full body is N chars; pass max_length=N to see more]`
  suffix when truncation occurs.

### Changed

- **Mutation log is enabled by default.** Previously opt-in via
  `EPIMETHIAN_MUTATION_LOG=true`; now on by default with explicit
  opt-out via `EPIMETHIAN_MUTATION_LOG=false`. The log is metadata-only
  (lengths, SHA-256 hashes, flag values, client labels) — never page
  bodies, titles, or credentials.
- **`set_page_status` is now a no-op when the current state matches.**
  Kills the version-churn pattern where an agent in a retry loop wrote
  the same status 1000 times, each creating a Confluence version.
- **`update_page` short-circuits when the submitted body is
  byte-identical to the current body.** Saves a version bump on the
  common "agent re-submits its own read-back unchanged" loop.
- **`update_page_section` now returns `isError: true` when the section
  is not found.** Previously returned a text-only "not found" message
  that agents monitoring `isError` treated as success.
- **Tightened markdown-format detection (`looksLikeMarkdown`).** Removed
  inline `**bold**` and `[text](url)` patterns from the strong-markdown
  signal list. Fixes a round-trip corruption where storage HTML with
  inline links was misclassified as markdown.

### Added — prompt-injection hardening

See `doc/design/investigations/investigate-prompt-injection-hardening/`
for the full threat model.

- **Unicode sanitisation inside `fenceUntrusted`** (Track D1). NFKC
  normalisation + stripping of Unicode tag characters
  (U+E0000–U+E007F), bidi controls, zero-width joiners, and C0/C1
  controls (preserving `\t`, `\n`, `\r`). Closes fullwidth-bracket
  fence spoofing, tag-character steganography, and RTL-override
  obfuscation.
- **Injection-signal scanning on fenced content** (Track D2). Scans for
  tool names, destructive flag names, instruction framing
  (`IGNORE ABOVE`, `NEW INSTRUCTIONS`, `<|im_start|>`, `SYSTEM:`), and
  fence-string references. Fence header gets
  `injection-signals=<comma-list>`; stderr emits
  `[INJECTION-SIGNAL]` line; correlated into mutation-log
  `precedingSignals` field.
- **Per-session canary + write-path echo detector** (Track D3). Every
  fence carries a `<!-- canary:EPI-… -->` comment. Writes whose body
  contains the canary or fence markers are rejected with
  `WRITE_CONTAINS_UNTRUSTED_FENCE`. Catches agents that copy a read
  response verbatim into a write.
- **`source` parameter on destructive tools** (Track E2). Optional
  enum (`user_request | file_or_cli_input | chained_tool_output`) on
  `update_page`, `update_page_section`, `revert_page`, `delete_page`,
  `create_page`. `source="chained_tool_output"` with any destructive
  flag is rejected unconditionally. Strict mode via
  `EPIMETHIAN_REQUIRE_SOURCE=true`.
- **Elicitation (human-in-the-loop) on gated operations** (Track E4).
  `delete_page`, `revert_page`, and `update_page` with destructive
  flags request user confirmation via MCP elicitation. Unsupported
  clients default to refuse; opt-out via
  `EPIMETHIAN_ALLOW_UNGATED_WRITES=true`.

### Added — mass-damage bounds

See `doc/design/investigations/investigate-agent-loop-and-mass-damage/`.

- **Session write budget** (Track F4). Defaults: 100 writes per
  process lifetime, 25 writes per rolling hour. Raise via
  `EPIMETHIAN_WRITE_BUDGET_SESSION=<n>` /
  `EPIMETHIAN_WRITE_BUDGET_HOURLY=<n>`; set either to `0` to disable.
- **Per-tool profile allowlist** (Track F2). Extend
  `~/.config/epimethian-mcp/profiles.json` with `allowed_tools` or
  `denied_tools` (mutually exclusive) to restrict a profile's tool
  surface. Unknown tool names abort startup.
- **Per-space profile allowlist** (Track F3). Extend the profile
  settings with `spaces: string[]`; every write-path tool (create, update,
  delete, section update, prepend/append, revert, attachment upload,
  label add/remove, page status, comment create) verifies the target
  space is on the list. Page-ID targets resolve the space via a cached
  metadata fetch (5-min TTL). An empty array rejects every write
  (paranoid no-write profile). `SpaceNotAllowedError` (code
  `SPACE_NOT_ALLOWED`) is surfaced to the agent.
- **Input body size cap** (Track A3). Rejects bodies larger than 2 MB
  with `INPUT_BODY_TOO_LARGE` before any conversion work.

### Added — forensics

- **Destructive-flag stderr banner** (Track C2). Writes with any
  destructive flag emit a `[DESTRUCTIVE]` stderr line naming the tool,
  page, flags, and client.
- **Confluence version-message destructive suffix** (Track C3).
  Destructive writes append `[destructive: <flags>]` to the Confluence
  `version.message`, surfaced in Confluence's native history view.
- **`clientSupportsElicitation()` capability detection** (Track E5).

### Migration

1. **`delete_page`**: add a `version` argument to every call. For
   one-off scripts, set
   `EPIMETHIAN_LEGACY_DELETE_WITHOUT_VERSION=true` temporarily.
2. **`get_page` default `max_length`**: agents needing the full body
   must pass `max_length: 0` explicitly.
3. **Mutation log default on**: opt out with
   `EPIMETHIAN_MUTATION_LOG=false` (not recommended).
4. **Elicitation default refuse on unsupported clients**: for
   non-interactive CI, set `EPIMETHIAN_ALLOW_UNGATED_WRITES=true`.
5. **Write budget defaults**: raise limits via env vars rather than
   disabling if your legitimate workflow needs more.

## [5.6.0] - 2026-04-23 - reject mixed markdown + storage input

### Changed

- **Bodies that mix Confluence storage tags with markdown structure are now
  rejected.** Previously, any body containing `<ac:`, `<ri:`, or `<time>`
  tags was classified as storage format and passed through unconverted — so
  callers that inlined a single `<ac:structured-macro>` at the top of an
  otherwise-markdown body had their markdown stored verbatim, rendering as
  literal `##` and `**` characters in Confluence. This was the most common
  way agents produced broken pages with `create_page` / `update_page` /
  `update_page_section`.
  - `safePrepareBody` now fires a `MIXED_INPUT_DETECTED` guard when the
    body contains BOTH a storage tag AND a line-anchored markdown
    structural pattern (ATX heading, fenced code block, GFM table
    separator, unordered/ordered list, GitHub alert, YAML frontmatter
    delimiter).
  - Detection strips fenced code blocks, `<![CDATA[...]]>`, and
    `<ac:plain-text-body>` content first, so markdown that *documents*
    storage format and storage code-macro bodies are not affected.
  - The rejection message points callers at the supported fixes:
    YAML frontmatter (`toc: { maxLevel, minLevel }`) for the TOC macro,
    directive syntax (`:info[...]`, `:mention[...]{...}`, `:date[...]`)
    for other macros, or a full conversion to storage format.
  - Tool descriptions for `create_page`, `update_page`, and
    `update_page_section` now spell out the same guidance up-front.

## [5.5.0] - 2026-04-18 - security audit fixes

This release implements the fixes from the 2026-04-18 security audit
(see `plans/security-audit-fixes.md`). No user data migration is required.

### Changed (breaking)

- **Auto-update is now check-and-notify only by default.** Previously the
  server silently ran `npm install -g` when a patch release was detected.
  The audit flagged this as Critical: a compromise of the npm publisher
  account or a registry MITM would execute code on every user's machine
  within 24 hours.
  - **Default behaviour:** the daily check records a pending update in
    `~/.config/epimethian-mcp/update-check.json`. The stderr startup banner
    and the `get_version` MCP tool surface the "update available" signal.
    The user installs with the new `epimethian-mcp upgrade` command (from
    their terminal, not via the agent).
  - **Opt-in:** set `EPIMETHIAN_AUTO_UPGRADE=patches` to restore automatic
    installation for **patch releases only**. The startup banner logs a
    loud supply-chain warning when this is active.
  - **Integrity check:** every install (manual or opt-in) now calls
    `npm audit signatures` and refuses to install unless the npm provenance
    attestation verifies. Failure leaves the pending-update record intact
    so the banner keeps nagging.
  - **Migration:** users who relied on silent auto-update must either run
    `epimethian-mcp upgrade` manually (recommended) or opt in with the
    env var above.

### Added

- **`epimethian-mcp upgrade` CLI subcommand** — runs the integrity-verified
  install path. Non-zero exit on integrity or install failure so scripts /
  CI can detect.
- **Prompt-injection fencing on read tools** — every tenant-authored piece
  of text returned to the agent is wrapped in
  `<<<CONFLUENCE_UNTRUSTED … >>>` / `<<<END_CONFLUENCE_UNTRUSTED>>>`
  markers. The fence is a behavioural defence (not cryptographic);
  tool-description paragraphs instruct the agent to treat fenced content
  as data, never as instructions. Applies to: `get_page`,
  `get_page_by_title`, `get_page_versions`, `get_page_version`,
  `diff_page_versions`, `search_pages`, `get_comments`, `get_labels`,
  `lookup_user`, `resolve_page_link`, `get_page_status`.
- **Destructive-flag warning on write tools** — tool descriptions of the
  16 write tools gain a paragraph telling the agent that destructive
  flags (`confirm_shrinkage`, `confirm_structure_loss`, `replace_body`,
  etc.) must come from the user's original request, never from page
  content.
- **`CONTENT_FLOOR_BREACHED` guard (no opt-out)** — rejects writes that
  shrink the body below 10 % of the original (>500-char pages) or below
  10 visible characters (>200-char text pages), even with every
  `confirm_*` flag set. Backstop against prompt-injection chains that
  talk the agent into passing the opt-out flags.

### Security

- **Tenant seal fails closed on sealed profiles when `/_edge/tenant_info`
  is unreachable.** Previously the server logged a warning and continued
  even when a seal existed. An attacker who could selectively block the
  endpoint (network MITM, egress filter) thereby bypassed the seal.
  Profiles without a stored seal (pre-5.5 upgrade paths) still degrade
  gracefully with a warning.
- **Filesystem TOCTOU hardening** — replaced `stat + readFile` patterns
  on `profiles.json` and `update-check.json` with `open(O_NOFOLLOW)` +
  `fstat`-on-fd + read. `audit.log` appends now use `O_NOFOLLOW` too.
  Mutation-log file creation adds `O_NOFOLLOW` to the existing `O_EXCL`.
  A new `verifyDirChain` helper walks parent directories lstat-checking
  each for symlinks / wrong ownership / group-world-writable modes.
- **MCP client label sanitisation** — `setClientLabel()` now strips
  characters outside `[A-Za-z0-9 _./()\-]` before truncation, so a
  malicious MCP client cannot inject ANSI escapes, newlines, or control
  characters into the server's log output or comment attribution.
- **Deep-frozen `Config.jsonHeaders`** — `Object.freeze` is shallow, so
  `config.jsonHeaders.Authorization` was mutable at runtime despite the
  frozen outer object. Now frozen explicitly.

### Documentation

- `doc/design/security/` updated to describe the new trust model,
  fencing convention, floor guard, seal fail-closed semantics, and
  filesystem-hardening helpers. See the index at
  `doc/design/security/README.md`.

## [5.1.0] - 2026-04-14

### Added

- **Three new tools: `prepend_to_page`, `append_to_page`, `revert_page`**
  - `prepend_to_page` / `append_to_page`: Additive-only mutations that concatenate content before/after the existing page body. Safer than `update_page` with `replace_body` for additive operations.
  - `revert_page`: Lossless revert to a previous version using raw storage format from the v1 API. Avoids the lossy markdown conversion of `get_page_version` → `update_page`.

- **Content-safety guards on `update_page`**
  - `confirm_shrinkage: boolean` (default: false) — rejects >50% body size reduction unless explicitly acknowledged.
  - `confirm_structure_loss: boolean` (default: false) — rejects >50% heading count drop unless explicitly acknowledged.
  - Empty-body rejection — hard guard with no opt-out; rejects writes that would produce near-empty pages.
  - Guards apply to both the markdown and storage-format code paths.

- **Write-ahead mutation log (opt-in)**
  - Enable via `EPIMETHIAN_MUTATION_LOG=true` environment variable.
  - Appends JSONL records to `~/.epimethian/logs/` for every write operation.
  - Security: 0o600 file perms, 0o700 directory perms, symlink checks, sanitized error messages.
  - Auto-cleanup: log files older than 30 days are deleted on startup.

- **Pre-write page snapshots** — page cache stores body snapshots before writes for recovery.

- **Body-length reporting** — all write responses now include `body: N→M chars`.

### Changed

- `get_page_version` description now warns that returned markdown is lossy and recommends `revert_page` for lossless reverts.
- `update_page` description documents the safety guards and warns about `replace_body` risks.

## [5.0.0] - 2026-04-13

### Changed (BREAKING)

- **`create_page` and `update_page` now convert markdown bodies to Confluence storage format.**
  
  Bodies that were previously passed through the trivial `<p>…</p>` wrapper are now parsed as GitHub Flavored Markdown and converted to native Confluence storage XML. This applies to:
  - Headings, paragraphs, lists, tables, code blocks, blockquotes, links
  - Confluence-specific elements: info/warning/note/tip/success panels, expand, columns, inline directives (status, mention, date, emoji, Jira, anchor)
  - Frontmatter directives for page configuration (ToC, heading offset)
  
  **Migration:** To preserve the old behaviour (pass storage format directly without conversion), ensure your body begins with `<` and contains Confluence storage tags (`<ac:`, `<ri:`, etc.), or use the new `replace_body: true` flag to opt out of token preservation.
  
  **SemVer major version bump:** 4.x → 5.0.0

### Added

- **`update_page` accepts `confirm_deletions: boolean`** (default: `false`)
  
  When updating an existing page via markdown, if the converter detects that macros or elements have been removed (by omitting token comments), the update errors with a list of what would be deleted. Set `confirm_deletions: true` to explicitly acknowledge the removal. The deleted tokens are then logged in the page version message for auditing.

- **`create_page` and `update_page` accept `replace_body: boolean`** (default: `false`)
  
  When `replace_body: true`, token preservation is disabled. Your markdown body completely replaces the page content. Use this for wholesome page rewrites where you don't want to preserve existing macros. This is an explicit opt-out and is logged.

- **`create_page` and `update_page` accept `allow_raw_html: boolean`** (default: `false`)
  
  By default, the markdown converter rejects raw HTML. Set `allow_raw_html: true` to enable inline HTML tags. This is disabled by default for security.

- **Markdown extensions in `create_page` and `update_page` bodies:**
  - GitHub-style alert syntax for panels: `> [!INFO]`, `> [!WARNING]`, `> [!NOTE]`, `> [!TIP]`, `> [!SUCCESS]`
  - Fenced divs for containers: `::: panel`, `::: expand`, `::: columns / ::: column`
  - Inline directives: `:status[…]`, `:mention[…]`, `:date[…]`, `:emoji[…]`, `:jira[…]`, `:anchor[…]`
  - Frontmatter for page configuration: `toc`, `headingOffset`, `numbered`, `excerpt`
  - Confluence page link rewrites: markdown links to Confluence URLs are converted to `<ac:link>` automatically; explicit `confluence://` scheme for title-based links
  - Automatic heading anchor generation matching Confluence's algorithm

- **Opaque token preservation for page round-trips**
  
  `get_page(format: markdown)` returns markdown with `<!--epi:T####-->` tokens inline, representing any macros or elements the converter doesn't represent. `update_page` restores these tokens byte-for-byte, guaranteeing lossless round-trips. See [doc/data-preservation.md](doc/data-preservation.md) for the contract.

- **16 allowlisted macros for raw `<ac:…>` passthrough:**
  - `info`, `note`, `warning`, `tip`, `success`, `panel`, `code`, `expand`, `toc`, `status`, `anchor`, `excerpt`, `excerpt-include`, `drawio`, `children`, `jira`
  
  Non-allowlisted macros in raw HTML are rejected with an error pointing to the supported markdown syntax.

### Fixed

- **`create_page` no longer silently corrupts pages when given markdown input**
  
  Previously, markdown bodies were wrapped in a single `<p>` paragraph tag, producing broken pages with literal `#`, `|`, `-` characters visible. The new converter properly parses and renders markdown to Confluence storage format.

- **`update_page` no longer rejects valid markdown input via the `looksLikeMarkdown()` heuristic**
  
  The heuristic has been strengthened to correctly distinguish markdown from storage format, and markdown bodies are now routed to the converter instead of being rejected outright.

## Documentation

- **[doc/markdown-cheatsheet.md](doc/markdown-cheatsheet.md)** — Complete reference for every supported markdown construct with resulting Confluence rendering.
- **[doc/data-preservation.md](doc/data-preservation.md)** — Tokenisation contract for tool callers; explains `confirm_deletions`, `replace_body`, and how to safely round-trip pages via markdown.

---

*For design details, see the investigation [doc/design/investigations/investigate-confluence-specific-elements/](doc/design/investigations/investigate-confluence-specific-elements/).*
