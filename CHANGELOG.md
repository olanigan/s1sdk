# Changelog

All notable changes to `s1sdk`. Format follows [Keep a Changelog](https://keepachangelog.com/en/1.1.0/);
versions follow [SemVer](https://semver.org/). While the package is `0.x`, breaking changes ship in
minor versions and are called out under **Changed**.

## [Unreleased]

### Fixed

- **OpenRouter `score` questions are accepted.** Score criteria are sent as level labels (strings). OpenRouter returned HTTP 400 for the numeric criteria that `score()` produces. The `score()` builder is unchanged, because Cloudflare needs numeric levels.
- **OpenRouter `score` answers are in the caller's levels.** OpenRouter reports the score as a 0-based legend index, so `1.91` meant level `2.92`. The score is now the probability-weighted mean of the level labels, and `probabilities` is keyed by those labels, as Levanto's is. A legend with non-numeric labels is left as reported.

### Added

- **`LevantoProvider`** (`src/providers/levanto.ts`). Noul and choice decisions go to `/v1/systemone`,
  score decisions to `/decide` (kind `scale`), and `extract()` to `/v1/extract`. Pinned to
  `levanto-sage-2.1` by default. Images, reasoning and grounding are rejected for now, not dropped;
  estimate and forecast fields are rejected too.
- **`provider: 'levanto'`** on `S1Client`, and a `LEVANTO_API_KEY` entry in the devx resolver. It
  sits after Cloudflare and before the local daemons, so it only wins when its key is set. Score
  levels can be labels that start with their number (`"Level 3: ..."`).

### Changed

- **`usage` is no longer estimated.** When a provider's reply reports no input-token count, the
  response's `usage` is `undefined` instead of a guessed `length / 4` (or flat `100`) figure. Output
  tokens default to `0`, since S1 decisions generate no output tokens. Affects TypeSafe, OpenRouter,
  Homestead and Cloudflare decisions (#9).
- **`modelUsed` reports the model the provider ran**, not the requested alias. The requested value
  is kept in the new optional `requestedModel` field (#13).
- **Decision replies are validated before they reach the caller.** A reply with no `answers`
  object, a requested question with no answer, or an answer whose value does not match its
  question type now throws a non-retryable `JevProviderError` (status 502). The SDK no longer
  returns the whole reply body as `answers`. Applies to TypeSafe, OpenRouter and Homestead (#10).
- **Partial decisions surface the completed work.** When some calls of a Levanto decision fail and others succeed, the client throws `JevPartialDecisionError`. It carries the answers that completed, `usage` for the calls that were billed, and `failedQuestions`. The original HTTP failure is its `cause`. Before, the completed calls were billed and their results were discarded. If nothing completed, the original error is thrown, as before. Partial errors are never retried, so a retry cannot bill completed calls twice.
  - Behaviour change: a 401 or 429 on one of several Levanto calls now arrives wrapped. Check `error.cause` where you branch on the error type.
- **`usage.cost`** (USD) is set when the provider reports a cost, currently OpenRouter. It is never estimated, and it is summed across calls only when every call reports one.
- **`fetch` option** on `S1Client` and on the `OpenRouterProvider`, `TypeSafeProvider` and `LevantoProvider` configs. It replaces the global `fetch` for those providers, so tests and callers that wrap `fetch` do not need global stubs.


## [0.1.1] — 2026-10-30

Experimental developer preview. Wire specs and model identifiers may still change.

### Added

- **`client.extract()` / Clairic structured extraction** carried over from #3: typed fields with
  calibrated confidence, `p_null`, and character spans. Requires Cloudflare Workers AI
  (`env.AI` binding or REST); `extract()` refuses to swap a decision model for Clairic implicitly.
- **Cloudflare transport seam**: one vendor, two transports (`binding` in-process, `rest`), chosen
  once at construction with no silent cross-transport fallback.
- **`devx` developer entrypoint** (`bun run devx`, `scripts/devx.ts`): one command for the whole
  local loop — `doctor` (which credentials and daemons are visible, and which provider wins),
  `smoke` (one real decision with latency and token counts), `example <id>`, `examples`.
- **Env-driven provider resolver** (`examples/shared/provider.ts`): strict priority
  TypeSafe → OpenRouter → Cloudflare → local Ollama → local Homestead, with a reachability probe
  before any local daemon is selected. `S1_PROVIDER` pins a backend without code changes and
  `S1_MODEL` overrides the default model.
- **`examples/00-quickstart.ts`**: provider-agnostic example that runs with no credentials.
- **`justfile` and `Makefile`**: identical targets (`doctor`, `smoke`, `example`, `examples`,
  `check`, `pack`, `release`) for whichever task runner the developer already has.
- **`.env.example`**: one annotated block per provider, plus the optional `S1_*` tuning variables.
- **Agent skill** (`skills/s1sdk/SKILL.md`): when a task is a System-1 decision, how to gate on
  calibrated confidence, how to read a result honestly, and the failure modes to check first.
- 19 new tests covering env loading, secret masking, candidate ordering, strict pinning, probe
  behaviour and offline fallback (128 total).
- **Release QA surface**: 76 further tests for `S1Judge` arbitration, OpenRouter/TypeSafe
  dispatch and error taxonomy, provider `decide()`/health aliases, and a packaged-artifact smoke
  test that packs the tarball, installs it, and exercises `require()`, `import()` and `tsc`
  (204 total).
- **[`RELEASE-CHECKLIST.md`](./RELEASE-CHECKLIST.md)**: the human + automated steps between a green
  branch and a published version, including fixture re-capture and live provider smoke.

### Changed

- Examples 01 and 02 no longer build a hardcoded client: they prefer their own provider and fall
  back down the chain, so a clone with a single key runs every example.
- `X-Client` is now built from `clientHeader()` everywhere instead of a hardcoded version string
  (`typesafe`, `homestead` were pinned at `0.1.0` while the package was `0.1.1`).
- `prepublishOnly` now runs the full gate (typecheck + tests + build) rather than build + tests.
- `bun run check` enforces coverage thresholds (`vitest.config.ts`: ≥85% statements/lines, ≥78%
  branches, ≥85% functions over `src/`); CI adds a Node 18/20/22 matrix and a dependency-surface
  job (zero runtime dependencies + `bun audit --production`).
- npm tarball also ships `examples/`, `skills/`, `scripts/` and this changelog.

### Fixed

- `S1Judge` matched destructive keywords as substrings of the proposed choice, so a read turn
  proposing `confirm` (contains `rm`) or `performance_report` was penalised as destructive, and
  `skill_lookup` matched `kill`. Keywords now match on normalized token boundaries, while
  `delete_file`, `deleteAll`, `drop-table` and `rm` are still detected.
- `devx example 0` resolved to `01-*` because a numeric target matched any file starting with the
  same first character.
- Probing disabled (`S1_SKIP_PROBE=1`) returned the first unverified local candidate instead of
  only trusting explicitly configured endpoints.

## [0.1.0] — 2026-10-04

First public preview: `S1Client` (`decide`, `systemOne`, `route`), `noul` / `choice` / `score`
primitives, middleware pipeline, transparent error propagation with no mock engine, and TypeSafe,
OpenRouter, Cloudflare and Homestead/Ollama providers.
