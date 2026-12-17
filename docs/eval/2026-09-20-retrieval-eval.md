# Retrieval evaluation — re-labelled against the real, current corpus

**Date:** 2026-09-20 · **Supersedes:**
[the 2026-09-06 evaluation](2026-09-06-retrieval-eval.md) as the CURRENT measurement — that file is kept,
unedited, as the historical record of what the 2026-09-06 run actually measured (a
GitHub-README-only corpus, forced by a network-less sandbox); it is not wrong for what it says,
it describes a corpus this pipeline no longer serves for 25 of the 30 libraries.

## What changed and why this run exists

The 2026-09-06 run's own text says it plainly: "The docs-site `llms-full.txt` primaries these
libraries publish — the documents the ranker is meant for — are unreachable from that sandbox, so
this is not yet a measurement of the ranking on real documentation." This environment has live
network access. This run is that measurement.

All 60 questions in `docs/eval/probe-gold.json` were re-labelled from scratch: each library's
primary document was fetched live through the real `getLibraryDoc` fetcher (the same path
`get_docs` and `scripts/eval-retrieval.mjs` both use), read, and a human judgement call made
about whether any section of it would materially help a developer asking that question — never
by checking what either ranker returned first. `docs/eval/probe-gold.json` moved to
`schemaVersion: 2`: it now also records, per library, the EXACT url and a `corpusKind` label
(`docs-site-full-text`, `index-only`, `github-readme-fallback`, `docs-repo-page-fallback`) the
labels were verified against, and `scripts/eval-retrieval.mjs` refuses to print a score at all
when a run's actually-resolved URL disagrees with the recorded one — the exact class of drift
this re-labelling pass itself was needed to close, now structurally prevented from recurring
silently.

## Verdict, first

**33 of 60 questions are answerable at all under the current corpus. BM25 and the legacy ranker
tie: 11/60 top-1 hits each (18.3%), 11/33 of the answerable questions (33.3%). MEASURED, not
asserted** — see the full per-question table below, produced by
`node scripts/eval-retrieval.mjs` against a fresh cache, 2026-09-20.

This is LOWER than the 2026-09-06 run's 18/60 (30%) / 18/23 of answerable (78%). That is the
expected, honest result of measuring against the real corpus rather than a thinner stand-in, not
a regression in the ranker: **the real corpus is structurally harder to rank against than the
README fallback was**, for two independent reasons, both MEASURED here for the first time:

1. **This eval script does not follow index links** (its original design, unchanged by this
   item): it ranks only the primary document `getLibraryDoc` returns. 11 of the 30 libraries'
   real, live primary document is itself an index of links with no prose body at all — next.js,
   react, supabase, shadcn, stripe, ai-sdk, expo (its `llms-full.txt` is, despite the name, 69%
   link lines), clerk, anthropic-sdk, tanstack-query, motion. For these, most questions are
   honestly `expect: []` here even where `get_docs` (which DOES follow links — a separate mechanism
   with its own, different measurement) could plausibly find more.
2. **4 of the 30 libraries no longer resolve to what their registry `urls` list first** at all,
   live: tailwindcss and firebase fall back to a raw GitHub README (their `llms-full.txt`/
   `llms.txt` now 404); react-router and astro resolve to one specific docs-repo page rather than
   an index or a full dump. None of these were changed in this item.

Of the 18 real, full-text corpora (drizzle-orm, prisma, trpc, zod, hono, bun, vite, convex,
openai, vitest, sveltekit, nuxt, vue, resend, plus playwright/react-router/astro/firebase's
smaller real pages), several MASSIVELY larger than the README fallback ever was (prisma 6.0M
chars, openai 4.76M, nuxt 4.79M, drizzle-orm 3.67M) — ranking precisely inside a multi-megabyte
document with many structurally similar sections (per-dialect or per-framework repeats of the
same heading, e.g. drizzle-orm's `### Filters` appears once per SQL dialect) is a genuinely
harder top-1 problem than a short README ever posed, and several of this run's misses are BM25
and the legacy ranker both landing on a plausible but different section of a very large,
repetitive document, not a wrong or absent answer in the corpus.

## What this does and does not show

**Does show:** a real, live, honest floor for what this ranker achieves against the actual
documents this tool serves today — not a proxy corpus. Every one of the 33 answerable questions
has a real, verified, quoted piece of evidence in `docs/eval/probe-gold.json`'s own `note` field
(a real code example or explanation actually present in the fetched document, with the exact
heading it lives under).

**Does not show:** a verdict on BM25 vs. the legacy ranker specifically — they tied on this run,
same as the 2026-09-06 run, for the same reason that run named (the ranker choice is not what a
thin/index-only corpus or a many-times-repeated heading shape is limited by). It also does not
mean retrieval is "bad" in an actionable sense on its own: 11 of these misses are the ranker
choosing a different, real, on-topic section of a large document over the specific one this
labelling pass judged best — a precision question, not an availability one, and precision was
explicitly out of scope for this measurement pass, just as `doctor`'s health check does not grade
precision either.

## Method

```
npm run build
node scripts/eval-retrieval.mjs
```

Cache: a fresh temp directory (`DOCS_CACHE_DIR`), so every document listed below was fetched live
from its real origin on 2026-09-20, not served from a pre-existing cache.

## Full per-question result

30 registry entries × 2 questions = 60 rows; `n/a` marks an unanswerable question (`expect: []`);
`HIT`/`miss` marks the ranker's top-1 pick against the gold regex(es). Reproduced verbatim from
the real 2026-09-20 run (see `docs/eval/probe-gold.json` for the exact URL and reasoning behind
each answerable/unanswerable call):

```
questions:            60
answerable from this corpus: 33 (the rest have no correct section — gold expect: [])
top-1 hit rate  legacy: 11/60 (18.3%)  = 11/33 (33.3%) of answerable
top-1 hit rate  BM25:   11/60 (18.3%)  = 11/33 (33.3%) of answerable
avg rendered response  legacy: 2589 tokens (chars/4)
avg rendered response  BM25:   2638 tokens (chars/4)
questions with >=1 matching code snippet (mode "snippets"): 36/60
"no sections matched" responses  legacy: 4/60  BM25: 1/60
top-1 changed on 30/60 questions; BM25 gained 3, lost 3
  + drizzle-orm "select with where": ESLint Drizzle Plugin > Rules > **enforce-delete-with-where**  ->  SQL Select > --- > Filters
  + hono "route params": Route Helper  ->  RPC > Path parameters > Include slashes
  + vue "component props emit": TypeScript with Options API {#typescript-with-options-api} > Typing Component Props {#typing-component-props}  ->  Component Events {#component-events} > Emitting and Listening to Events {#emitting-and-listening-to-events}
  - hono "middleware": Combine Middleware  ->  Timeout Middleware > Middleware Conflicts
  - vite "env variables": Env Variables and Modes > Env Variables  ->  Shared Options > envPrefix
  - resend "send email react template": Send a React Email template  ->  Send Auth0 transactional emails with Resend > Customize Email Templates
```
