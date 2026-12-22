# Changelog

All notable changes to `pi-agent-mcp` are documented in this file.
The format follows [Keep a Changelog](https://keepachangelog.com/en/1.1.0/), and this project intends to follow [Semantic Versioning](https://semver.org/spec/v2.0.0.html).

> **Note on npm releases:** Prior to `1.0.0-rc.1`, npm `pi-agent-mcp` only held the placeholder `0.0.0` (published `2026-05-11`).

## [Unreleased]

## [1.0.0-rc.1] - 2026-12-22

First release candidate consolidating Phases 0–3 and all 11 external security/correctness audit fixes. Legacy `dsh_*` MCP tool names remain as deprecated aliases in this release candidate and will be removed in the next release.

### Fixed
- **Security & correctness audit fixes:**
  - Included untracked (new) files in `diffWorkerChanges()` (`src/git.ts`), tracked `diffTruncated`/`diffTotalBytes`, raised review cap to `64_000` chars (`PI_MAX_REVIEW_DIFF_CHARS`), and blocked approval in `runPiReview()` whenever a diff is truncated.
  - Hardened `src/command-policy.ts` against chaining (`;`, `&&`, `||`, `|`, backticks, `$(`, redirections, newlines), separated `rm -r -f` / `rm --recursive --force` / `~` / `$HOME`, and `git -C . push`, using token-boundary prefix matching under allowlists.
  - Routed verification commands (`src/verify.ts`) through Docker with forced `--network none` whenever `PI_SANDBOX_MODE=docker`.
  - Added `validateEndpointOverride()` (`src/providers.ts`) blocking unconfigured endpoint origins and preventing provider API keys from ever being sent to a different origin; removed `endpoint` from deprecated `dsh_*` MCP schemas.
  - Fixed unreliable cancellation (`child.exitCode === null && child.signalCode === null` instead of `!child.killed`), added `CANCELLED` task status without retry/overwrite, and aborted active verification on cancel.
  - Converted `runVerificationPipeline()` to async `spawn` so MCP stdio, cancellation, and Web UI stay responsive while tests execute.
  - Exposed `worktreePath` and `warnings` on `PiTaskResult`, retained approved worktrees by default (`PI_CLEANUP_ON_APPROVE=true` opts into auto-delete), added `pi_apply_task` and `pi_discard_task` MCP tools, and warned (or failed with `PI_REQUIRE_CLEAN_WORKTREE=true`) when the primary tree has uncommitted changes.
  - Removed the `VITEST` auto-approve shortcut from `src/review.ts`, corrected the `pi_run_task` tool description, and ran `npm audit fix` (resolving 12 of 13 advisories; only breaking `zod@4` remains).

### Added
- **Benchmarks, metrics & reviewer audit (Phase 3):**
  - Added `src/metrics.ts` computing pass rate, review approval rate, average repair rounds, average duration, estimated worker tokens, and estimated paid tokens saved (`chars / 4`, transparently labeled as an estimate), exposed on `PiTaskResult.metrics`, `GET /api/metrics`, `GET /api/status`, and the Web UI dashboard.
  - Added 20 self-contained ESM benchmark tasks (`benchmarks/tasks.json`) across 5 categories (`bug-fix`, `refactor`, `security`, `algorithm`, `migration`) and 6 planted-bug reviewer-audit diffs (`benchmarks/reviewer-audit.json`).
  - Added `src/benchmark.ts` (`npm run benchmark`) supporting `--mode dry-run`, `--mode worker`, `--mode reviewer-audit`, and `--mode compare`.
  - Added `benchmarks/README.md`, `tests/metrics.test.ts`, and `tests/benchmark.test.ts`.
- **Reliability & cross-platform reach (Phase 2):**
  - Added `windows-latest` to `.github/workflows/ci.yml` matrix (3 OSes × Node 20 & 22).
  - Added cross-platform Node scripts `scripts/setup.mjs` and `bin/pi-live.js` (with `setup.sh` and `bin/pi-live` kept as thin POSIX wrappers), pure-Node `PATH`/`PATHEXT` lookup in `src/pi-bin.ts`, `execFileSync` git calls in `src/git.ts`, cross-platform PID-file + `netstat`/`lsof` daemon management in `src/web.ts`, and `PI_WORKTREE_ROOT` + `core.longpaths` support in `src/worktree.ts`.
  - Added `.pi-agent.json` schema-validated repo configuration (`src/repo-config.ts`) and multi-language verification detection (`pytest`, `go test`/`go vet`, `cargo test`/`cargo check`, Maven, Gradle, Make, npm) in `src/verify.ts`, still enforced through `evaluateCommandPolicy()`.
  - Added per-task wall-clock deadline, `maxOutputBytes`, and `maxTokensEstimate` caps in `src/runner.ts`, and fixed `runPiTask()` passing the untouched primary workspace into `runPiReview()` by adding `skipVerification: true`.
  - Added `sweepStaleResources()` in `src/task-store.ts` to reclaim dead-PID locks immediately, recover interrupted tasks, clean leftover `APPROVED` worktrees, and optionally prune expired `FAILED`/`CANCELLED` worktrees via `PI_ORPHAN_WORKTREE_TTL_MS`.
  - Added full cross-platform end-to-end loop test (`tests/e2e-loop.test.ts`) plus `tests/repo-config.test.ts` and `tests/task-recovery.test.ts`.
- **Security hardening (Phase 1):**
  - Switched `sanitizedEnvironment()` in `src/security.ts` from a blocklist to a strict OS/runtime allow-list (with explicit opt-in via `PI_WORKER_ENV_ALLOWLIST`) plus constant-time `safeEqualString()` comparison.
  - Added `src/command-policy.ts` with built-in deny rules (`git push`, `rm -rf /`, piped `curl`/`wget` to shell, `mkfs`, `dd if=`, `shutdown`, `reboot`, fork bomb) and configurable allow/deny lists enforced in `src/verify.ts`.
  - Added optional Docker sandbox wrapper (`src/sandbox.ts`, `PI_SANDBOX_MODE=docker`, `PI_SANDBOX_IMAGE`, default `--network none`).
  - Hardened Web UI (`src/web.ts`, `src/web-html.ts`): token auth required by default even on loopback (auto-generated `0600` token at `~/.pi-agent-mcp/web-token` with `/?token=...` cookie exchange), fail-closed non-loopback startup without `PI_WEB_TOKEN`, wildcard CORS removed, `Host` / `Origin` checks, `X-CSRF-Token` enforcement on cookie-authenticated `POST` requests, and `nosniff`/`DENY`/`no-referrer` headers.
  - Expanded `SECURITY.md` with a full threat model, known limitations, and vulnerability reporting guidance.
- `.env.example` documenting all supported environment variables with safe placeholders.
- ESLint flat config (`eslint.config.js`) and Prettier config (`.prettierrc`, `.prettierignore`).
- `lint`, `format`, and `format:check` npm scripts, enforced in `.github/workflows/ci.yml`.
- One-time stderr deprecation warnings when legacy `dsh_*` MCP tool aliases are invoked.
- This `CHANGELOG.md`.

### Changed
- Finished renaming defaults and docs from `dsh` to `pi`:
  - Worktree isolation path moved from `.dsh/worktrees/<task-id>` to `.pi/worktrees/<task-id>` (task-store cleanup still recognizes legacy `.dsh/worktrees/` paths).
  - Updated `.gitignore` to track `.pi-live.md` and `.pi/worktrees/` (and keep `.env.example` tracked).
  - Updated `package.json` keywords, `README.md`, `ARCHITECTURE.md`, `SECURITY.md`, `scripts/setup.sh`, `src/web-html.ts`, and all client templates under `integrations/`.
  - Marked legacy `dsh_*` MCP tools and `Dsh*` TypeScript compatibility exports as deprecated (slated for removal in the next release).
- Replaced hardcoded private server URLs in README, integration guides, and `scripts/setup.sh` with safe local/placeholder defaults.
- Formatted `src/**/*.ts` and `tests/**/*.ts` with Prettier, expanding minified single-line functions into readable code.

### Removed
- Obsolete `bin/dsh-live`, `bin/dsh-stream.js`, and `integrations/antigravity/agents/dsh-worker.md`.
- Duplicate `folder.md` (old copy of `ARCHITECTURE.md`).

## [Pre-release History] (2026-09 to 2026-10)

Highlights landed on `main` prior to the first tagged release:
- **Isolation & Lifecycle (#13, #14, #16, #17):** Detached git worktree isolation per task, macOS path resolution fix, deterministic npm verification pipeline, fail-closed structured review verdict parsing, bounded retry loops, persistent locked JSON task store (`~/.pi-agent-mcp/tasks.json`), workspace allowlist (`PI_WORKSPACE_ROOTS`), Web UI auth/rate-limit/body-size hardening, and removal of embedded private provider defaults.
- **Rules & Docs:** Switched dual-agent delegation from automatic to on-demand and removed retired skill references.
- **Web UI Companion (port 7081):** Dynamic Pi model/provider discovery engine, native HTTP + SSE server, dark-mode dashboard with live streaming, and daemon lifecycle MCP tools (`pi_web_start`, `pi_web_status`, `pi_web_stop`).
- **Pi Migration:** Added `pi-agent-mcp` package name, multi-provider routing (`freetoken`, `nvidia-nim`, `ollama`, `openrouter`), `pi` binary resolver/doctor, `pi-live` terminal streamer, headless `runPiTask`, `pi_review_task`, and `pi_*` MCP tools with `dsh_*` aliases.
- **Initial Engine:** `dsh-agent-mcp` MCP server, git snapshotting and multi-repo diffing, cancellation registry, Vitest suite, `scripts/setup.sh`, and GitHub Actions CI/publish workflows.
