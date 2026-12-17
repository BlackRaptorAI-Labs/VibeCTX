# Changelog

Published releases and the next prepared release of VibeCTX. Development builds between 0.1.2 and 0.3.0 were never
published to npm or as a GitHub release. Open limits are in
[docs/known-limitations.md](docs/known-limitations.md).

## 0.4.0 — 2026-12-16

This minor release adds read-only local documentation sources. It includes all unpublished
0.3.2 work; 0.3.2 will not be published separately. Existing 0.3.0+ HTTPS configs continue to
work without changes.

### Local documentation

- Configure `type: "local"`, a source `path`, an optional Markdown `index`, and `include` /
  `exclude` globs. Paths resolve relative to the config file; fresh clones need no warm step.
- Every retrieval rereads and hashes the checkout. Changed bytes (even with restored mtime),
  file deletion and Git HEAD changes invalidate the derived local index. Missing or unsafe
  sources never fall back to stale content.
- `get_docs` and `search` return file:line ranges, headings, Git commit, file mtime and header
  metadata (Version, Status, Type, Owner, Last reviewed). `currentOnly: true` restricts local
  results to Status: Current; Superseded and Retired documents carry warnings.
- `list_libraries` identifies local sources; `list_documents` lists documents linked from the
  configured index with each document's version and status.
- Local sources never fetch or upload. Hidden paths, secret/key/certificate patterns and
  symlinks are skipped. Derived indexes remain under `~/.vibectx` (or `VIBECTX_CACHE_DIR`).
- Includes the post-0.3.2 consent corrections, `ip-address` 10.7.4 security update, and
  content validation before reusing the parsed search index.

### Review corrections

- Validate source ancestors and complete snapshots before delivering local results; refuse
  changed files, directory membership, or Git HEAD without serving cached content.
- Bound glob matching, Markdown parsing, line and section counts, and derived-cache size.
  Parse heading and reference links in Markdown indexes while ignoring fenced examples.
- Include diagnostics and citations in response budgets; refuse snippets without actual code.
  Fence document-derived paths, headings, metadata, and local library names as retrieved data.

- Correct local warm/autowarm availability without overwriting shared HTTPS search postings;
  report local listing failures as MCP errors. Observe binary-file transitions and enforce
  directory enumeration limits before sorting. Use platform temporary directories in tests.
- Record local retrieval/revision activity and log search after final delivery validation.
  Verify both newly bundled dependencies in the package-content test.
- Preserve configured proxies and NO_PROXY while pinning environment-proxy tunnel targets.
  Accept unrouted kernel tunnel placeholders in the isolation check while refusing other
  devices, non-loopback addresses, and non-loopback IPv4/IPv6 routes.

- Preserve runtime-installed native proxy exclusions, align CONNECT Host and target, and
  retry eligible tunnel failures across checked addresses without resetting cancellation.
  Remove cancelled fetches from the concurrency queue without waiting for an active request.
  Limit owned environment proxy pinning to HTTP(S); retain caller-owned proxy policy.
- Propagate local retrieval/refresh failures as MCP errors, normalize CRLF excerpt accounting,
  recognize empty document bodies, and keep filesystem-authored search diagnostics bounded.
- Parse single-line frontmatter comments and quoted scalars. Probe the Home runner before
  privileged installation using the same route-aware isolation policy as the suite.
- Update compatible development dependencies; production and full dependency audits are clean.
- Add Node 26 to the Ubuntu CI matrix to cover newer native proxy behavior. Refresh pinned
  setup-node/upload-artifact actions and cancel superseded CI runs. Bound offline npm fixture
  processes and allow time for the uninstall contract check.
- Reconcile release notes, source/export guidance and public limitations: 0.3.2 was never
  published, and its notes are superseded by this release.

### Network and text hardening

- Successful DNS answers are pinned to the actual HTTPS connection, retaining certificate
  verification and SNI. Redirects repeat the check. Includes the TLS fixture callback fix.
- Reject invalid address answers, double-dot hosts, and additional embedded-private IPv6 forms.
- Extend consent checks to registry subdomains; stop redirects and Markdown retries after
  consent is revoked. Remove terminal escape sequences and invisible controls from replies.
- Existing DNS defaults and config opt-ins are preserved. Strict DNS remains opt-in; the
  non-strict lookup-failure fallback is explicitly documented as unpinned.
- Add and bundle `undici` 7.30.1 for the checked-address dispatcher.
- Refresh compatible bundled transitive dependencies: `@hono/node-server` 2.1.13,
  `hono` 4.13.27, `cross-spawn` 7.1.2, `body-parser` 2.4.0, `fast-uri` 3.1.9,
  and `qs` 6.17.2.
- Upgrade and bundle Zod 4.6.7, fixing collection-validation advisory
  GHSA-mrhx-c7xc-m3w5. Preserve configuration validation messages and abort invalid custom
  fields before later refinements. Oversized MCP arrays fail with a bounded size error.
- The production dependency audit reports zero vulnerabilities after the Zod upgrade.

### Included unpublished 0.3.2 changes

Safer handling of the network consent question, documentation and source clarity, and security
updates to two bundled dependencies. Upgrading from 0.3.1 needs no config change. If your MCP
client cannot show the consent question and you want VibeCTX to look up packages it does not
know, run `vibectx consent allow` once.

### Network consent

- Only an explicit Allow or Decline is saved. Closing the consent question, letting it time
  out, or an answer VibeCTX cannot read now keeps that call cache-only, saves nothing, and asks
  again on the next call that needs the network. 0.3.1 treated these as consent, went online,
  and did not ask again.
- When the MCP client cannot show the question, VibeCTX still downloads public docs from
  configured and package-provided documentation sites, but it no longer sends package or
  dependency names and pinned versions to npm or PyPI until you run `vibectx consent allow`.
  The reply says what was skipped and gives that command. The notice appears on the first
  network call each time the server starts, and once on the server's stderr, instead of only
  once ever.
- An online `vibectx doctor`, `resolve` or `warm` no longer saves an answer, so an MCP client
  that can ask still asks. After a saved decline these commands still download public docs, but
  no longer send package or dependency names to npm or PyPI; they print one line naming what
  was skipped and the command `vibectx consent allow`.
- These rules also cover config URLs on a fixed list of known npm and PyPI package hosts,
  including capitalized or trailing-dot spellings. New or unlisted hosts may still be requested.
- A `consent.json` from 0.3.1 that says `disclosed` is treated as no answer. A saved `allowed`
  or `declined` is kept.
- Declining (including `vibectx consent deny`) now stops a running `refresh`, `warm_project`,
  `doctor` or background revalidation before its next request. A request already in flight
  may finish.

### Security

- The bundled hono dependency is updated to 4.13.11, fixing advisory GHSA-5r4p-p66f-jhc7.
  VibeCTX communicates over stdio and does not use the affected feature.
- The bundled `@modelcontextprotocol/sdk` is updated from 1.31.0 to 1.32.1. The four advisories
  below name 1.32.0 as fixed. VibeCTX runs only as a stdio server and does not use the affected
  features.
- GHSA-22jm-h49p-29qw: experimental tasks were not tied to the session that created them.
  VibeCTX does not turn on the tasks feature.
- GHSA-6prh-2h8m-c8cw: the HTTP client transports followed cross-origin redirects. VibeCTX does
  not use the SDK's HTTP client.
- GHSA-rvq5-wwqv-78pq: HTTP server bearer authentication accepted tokens issued for another
  service. VibeCTX runs no HTTP server.
- GHSA-46jr-4wx8-v453: one HTTP request could exhaust server memory during validation. The
  advisory states that stdio-only servers are not affected.
- One SDK change is visible to MCP clients: a call to a tool whose inputs are all optional
  (`list_libraries`, `refresh`, `doctor`, `warm_project`) that leaves out `arguments` now runs
  exactly as if it sent `{}`, including the network consent check. 0.3.1 rejected such a call as
  invalid.

### Setup

- README has one "Add VibeCTX to your MCP client" section: the `mcpServers` entry, the npm and
  offline `npx` forms, and how to remove VibeCTX again.
- Copy-paste setup and removal for Claude Code and Cursor, in their own README sections beside
  the general one, including the offline `npx` form pinned to this version.

### Docs

- The README's example `Source:` line for a resolved package shows the `· not version-matched`
  marker VibeCTX prints.
- README states how a built-in or config library matches versions: a listed major
  (`versionUrls`) is served from its own sources; any other version gets the latest docs, marked
  not version-matched; if a listed major's sources fail with nothing cached, VibeCTX says so
  rather than serving the latest.
- The config notes state when two entries whose names differ only by `-`, `_` or `.` are
  refused, and when the later one replaces the earlier.
- The Known limitations section, the example config and the README name published releases only.

### Source

- Code comments and test names were revised to describe current behaviour; comments that
  described older behaviour were corrected.

## 0.3.1 — 2026-10-07

Honesty and notice fixes found in the 2026-10-05 field audit of 0.3.0. Upgrading from 0.3.0
needs no config change.

### Version matching

- When a requested `version` cannot be matched, the reply now says what that means first:
  "Not version-matched: you asked for <name> <version>, but VibeCTX has only the latest <name>
  docs for this library. Check APIs against <version>." Every such reply's `Source:` line ends
  with `· not version-matched`; a reply too small to hold that marker is refused instead.
- A built-in or config entry can list sources per major version (`versionUrls`). An explicit
  `version` whose major is listed is served from them, and the reply says
  `Version-matched: major N (from <url>)`. Shipped: prisma 6 and 7, ai-sdk 4, and
  TanStack Query 4. If those sources cannot be fetched and nothing is cached, the reply
  says so and does not fall back to the latest docs.

### Notices

- The five libraries built in through 0.1.2 (fastify, fastify-type-provider-zod, timescaledb,
  pgvector, aws-cdk) are named once per process when requested with no config entry, with a
  link to the example config. timescaledb, pgvector and aws-cdk are no longer looked up on npm
  or PyPI, where those names lead to a different package, and a record 0.3.0 saved for them is
  ignored.
- A config entry with the same name as a built-in still replaces the whole built-in entry. This
  is now stated once on stderr at load and once in that library's first `get_docs` reply.
- A primary candidate refused for being larger than 25 MiB is now named in the `get_docs`
  reply, in a notice of at most 500 characters (a count summary when space is tight, left out
  when the budget cannot hold it beside the answer), and in `vibectx doctor`. A stale copy served
  after such a refusal no longer says the sources were unreachable.

### Retrieval

- Section selection skips a non-empty section body that is byte-identical to one already
  chosen, then keeps filling the budget. Heading-only sections are never dropped.
- TanStack Query starts from its Query-specific index, `https://tanstack.com/query/latest/llms.txt`,
  with the earlier sources kept as fallbacks.

### Security

- Bundled dependencies updated: `@modelcontextprotocol/sdk` 1.29.0 → 1.31.0 (GHSA-6qxp-vccf-f47h) and `proxy-addr` 2.0.7 → 2.0.8 through an override (GHSA-jqcg-44mw-7w3h). VibeCTX's own code reaches neither vulnerable path.

### Local paths

- The cache-permission repair command shows the real cache path only when stderr is a real
  terminal. Elsewhere it reads `chmod 700 "$VIBECTX_CACHE_DIR"` with a note naming the config
  folder. `vibectx doctor`'s human output redacts local paths when stdout is not a terminal.
  MCP tool replies stay redacted.

### Docs

- README: the upgrade notes list the five removed built-ins; a cached `npx` launch is documented
  as still checking the npm registry, with `npx --offline @blackraptorai/vibectx@0.3.1` as the
  no-network form; unattended consent is documented (`vibectx consent allow` or `deny` with the
  same `VIBECTX_CACHE_DIR`, before the server starts); a same-name config entry is documented as
  replacing the built-in entry.

## 0.3.0 — 2026-10-03

The first release from github.com/BlackRaptorAI-Labs/VibeCTX and the first npm release since
0.1.2 (published 2026-10-03). A large hardening release. Highlights:

- **Consent:** the first tool call that needs the network asks once (or discloses once when the
  client cannot ask), and the answer is remembered in `consent.json`. Connecting makes no
  network request.
- **Version matching:** `get_docs` accepts `version` and matches an exact pinned release where a
  versioned document exists, saying so when it falls back to the latest docs.
- **Project-scoped warming:** background warming covers the project's own dependencies; the
  full warm is opt-in (`VIBECTX_AUTOWARM=all`).
- **Search:** accented words and Chinese, Japanese and Korean text are tokenized.
- **Honest answers:** every served document names its source, fetch time and freshness;
  retrieved text is fenced and labelled as data; failed tool calls return a fixed error message.
- **`vibectx doctor`:** probes every built-in library with developer questions.
- **Activity log:** rotates into linked archives instead of being erased; `vibectx log --trail`.
- **Bug reports:** `report_bug` shows an anonymized preview; only your confirmation creates an
  issue link.
- **Safety:** cache symlink refusal, owner-only files and bounded reads; private and reserved
  address ranges refused after DNS resolution; bounded links and redirects.
- **Default registry:** 30 libraries chosen for the product's audience. Five earlier built-ins
  (fastify, fastify-type-provider-zod, timescaledb, pgvector, aws-cdk) moved to
  `docs/examples/node-api-stack.vibectx.config.json`.
- **Breaking:** every config URL must be `https:`; automatic discovery reads
  `vibectx.config.json` (rename an old `docs-cache.config.json`).
- **Breaking:** two config entries in different layers whose names differ only by `-`, `_` or
  `.` are refused unless the earlier entry declares `ecosystem: "pypi"` or the later one names
  the earlier in `replaces`. Only the earlier entry's `ecosystem` is checked, so a later npm or
  undeclared twin of a PyPI entry replaces it without `replaces`. In 0.1.2 they loaded as two
  separate entries.

On 2026-10-03, after 0.3.0 was published, `@blackraptorai/vibectx` 0.1.2 and the older
`@blackraptorai/docs-cache-mcp` package were removed from npm. A pinned launch of either
no longer starts; use `@blackraptorai/vibectx@0.3.0` or later.

## 0.1.2 — 2026-07-18

Published to npm on 2026-07-18 as `@blackraptorai/vibectx`, renamed from
`@blackraptorai/docs-cache-mcp` (versions 0.1.0 and 0.1.1). A local MCP server that fetches
official library documentation (llms.txt first), caches it to disk and serves matching sections,
with the tools `get_docs`, `refresh` and `list_libraries` and a default registry of nine
libraries, including the five that later moved to the example config (fastify,
fastify-type-provider-zod, timescaledb, pgvector, aws-cdk).

0.1.2 predates fixes for a redirect escape in the fetcher, a slow link pattern that could stall
on hostile input, and unbounded response sizes. It was removed from npm on 2026-10-03.
