# Security Model & Threat Model

## 1. Scope & Trust Boundaries

`pi-agent-mcp` bridges a frontier AI assistant (Lead Architect) to a headless `pi` coding agent running against a configured OpenAI-compatible LLM provider, plus an optional local Web UI dashboard.

| Component | Trust Level | Notes |
| :--- | :--- | :--- |
| Primary AI assistant / caller | Trusted (configured operator) | Supplies workspace paths and task briefs via stdio MCP. |
| `pi-agent-mcp` server | Trusted local process | Enforces workspace boundaries, worktrees, env allow-list, command policy, and Web UI auth. |
| Target repository contents | **Untrusted** | Files, comments, issues, and diffs may contain prompt injection. |
| LLM worker output & shell commands | **Untrusted** | Model-chosen edits and commands run inside the worker context. |
| Local / external model provider | Semi-trusted | Receives task briefs, code snippets, and diffs; never receives unrelated host secrets. |
| Web UI browser / remote clients | **Untrusted until authenticated** | Must hold `PI_WEB_TOKEN` (or the `HttpOnly; SameSite=Strict` session cookie) and pass Host/Origin/CSRF checks. |

## 2. Mitigations Implemented

### Workspace boundary
Set `PI_WORKSPACE_ROOTS` to a comma-separated allowlist of absolute workspace roots. `pi_run_task` rejects any workspace outside this list. The default is unrestricted for local convenience; production deployments should configure the allowlist.

### Git isolation
Repository tasks execute in detached worktrees under `.pi/worktrees/<task-id>`. The primary working tree is not used as the worker `cwd`. Approved worktrees are removed after diff capture; failed or cancelled worktrees are retained for inspection.

### Strict environment allow-list (`src/security.ts`)
Child worker and verification subprocesses **do not** inherit `process.env`. Only safe OS/runtime variables (`PATH`, `HOME`, `USER`, `SHELL`, `TERM`, `LANG`, `LC_*`, `XDG_*`, `TMPDIR`/`TMP`/`TEMP`, Windows runtime vars, `NODE_ENV`, `CI`, `NO_COLOR`, `COLORTERM`, `FORCE_COLOR`, `NPM_CONFIG_CACHE`) are passed through by default.
- Host secrets (`OPENAI_API_KEY`, `ANTHROPIC_API_KEY`, `AWS_*`, `AZURE_*`, `GCP_*`, `GITHUB_TOKEN`, `GH_TOKEN`, `NPM_TOKEN`, `DATABASE_URL`, `*_SECRET`, `*_PASSWORD`, `*_TOKEN`, etc.) are never inherited.
- Only the selected provider's endpoint and API key are injected into the worker environment.
- Operators who intentionally need an extra variable can list exact names (no wildcards) in `PI_WORKER_ENV_ALLOWLIST`.

### Verification command policy (`src/command-policy.ts`)
Commands run directly by `src/verify.ts` (including `pi_review_task`'s `testCommand` and `PI_VERIFY_COMMAND`) are checked before spawning a shell:
- Built-in deny rules block high-risk patterns including `git push` (including global flags such as `git -C . push`), `rm` recursive+force variants targeting `/`, `/*`, `~`, `$HOME`, or `%USERPROFILE%`, `curl`/`wget` piped to a shell, `mkfs`, `dd if=`, `shutdown`, `reboot`, and fork bombs.
- When an allowlist (`PI_COMMAND_ALLOWLIST` / policy file `allow`) is active, shell chaining, piping, substitution, and redirection operators (`;`, `&&`, `||`, `|`, backticks, `$(...)`, `<`, `>`, newlines) are rejected and allowlist entries must match at a command-prefix token boundary.
- **Note:** Text-based filtering is defense-in-depth only; real isolation requires running both the worker **and** verification inside a container sandbox.

### Optional container sandbox (`src/sandbox.ts`)
Set `PI_SANDBOX_MODE=docker` and `PI_SANDBOX_IMAGE=<image>` to wrap **both** `pi` worker invocations and `src/verify.ts` verification commands inside Docker with:
- `--read-only`, `--tmpfs /tmp`, `--cap-drop ALL`, `--security-opt no-new-privileges`
- Only the task worktree mounted at `/workspace` (no host home directory or Docker socket)
- `--network none` by default for the worker (override explicitly with `PI_SANDBOX_NETWORK`) and **always `--network none`** for verification checks
- Environment variables forwarded by name (`-e KEY`) rather than passing secret values on the `docker run` command line

### Endpoint override restriction (`src/providers.ts`)
Any `endpoint` override passed to `buildPiRunnerEnv()` or `runPiReview()` is validated against configured provider origins (`getProviders()`) plus explicit `PI_ALLOWED_ENDPOINT_ORIGINS`. Unconfigured origins fail closed, and a provider's API key is never sent to a different origin.

### Web UI hardening (`src/web.ts`)
- Binds to `127.0.0.1` by default and **refuses to start** on a non-loopback `PI_WEB_HOST` unless `PI_WEB_TOKEN` is explicitly set.
- **Requires authentication by default even on loopback:** if `PI_WEB_TOKEN` is unset, generates a 32-byte CSPRNG token stored with mode `0600` at `~/.pi-agent-mcp/web-token` (or `PI_WEB_TOKEN_FILE`) and prints the one-time login URL `http://127.0.0.1:<port>/?token=<token>` on `stderr`.
- Browser visits to `/?token=<token>` exchange the token for an `HttpOnly; SameSite=Strict; Path=/` cookie and `302` redirect to `/` so the token is stripped from the URL bar. API callers use `Authorization: Bearer <token>`.
- Token and CSRF comparisons use constant-time SHA-256 digest matching (`timingSafeEqual`).
- Wildcard CORS (`Access-Control-Allow-Origin: *`) is removed; `Host` headers are validated against loopback hostnames (DNS rebinding defense), and cross-origin `OPTIONS`/`POST` requests are rejected.
- Cookie-authenticated `POST` requests require a valid per-server `X-CSRF-Token` header.
- Includes `X-Content-Type-Options: nosniff`, `X-Frame-Options: DENY`, `Referrer-Policy: no-referrer`, per-client rate limiting (120 req/min), and a 1 MB JSON body cap.

### Provider credentials
No private inference endpoint or API key is embedded in runtime defaults or sample configs. Public provider listing endpoints (`pi_list_providers`, `GET /api/config`) strip API keys.

## 3. Known Limitations & Non-Goals

- When `PI_SANDBOX_MODE=none` (default), the external `pi` CLI executes shell commands directly as the current OS user. `src/command-policy.ts` protects commands invoked by `src/verify.ts`, **not** arbitrary shell commands executed internally by `pi`. Use `PI_SANDBOX_MODE=docker` or run the MCP server inside an OS/container sandbox with a restricted user account when working with untrusted repositories or prompts.
- Any local process running as the same OS user can read `~/.pi-agent-mcp/web-token`. Use a dedicated service account for multi-user or hardened hosts.
- `PI_SANDBOX_MODE=docker` with default `--network none` blocks outbound network access including remote model providers; operators must explicitly configure `PI_SANDBOX_NETWORK` (ideally a restricted egress network allowing only the model server).

## 4. Reporting Vulnerabilities

Please **do not** open public GitHub issues for security vulnerabilities or active exploits. Report security issues privately via GitHub Security Advisories on the repository (Security → Advisories → Report a vulnerability) or contact the maintainer listed in `package.json` with reproduction steps and impact.
