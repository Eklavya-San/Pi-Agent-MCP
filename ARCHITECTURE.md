# Pi-Agent-MCP: Product Architecture & System Flow Guide

> **Document Purpose:** Architectural breakdown, end-to-end execution flow, and folder structure reference for `pi-agent-mcp`.

---

## 1. What This Tool Is

**Pi-Agent-MCP** is an open-source **Model Context Protocol (MCP) server and multi-agent orchestration engine** that bridges frontier AI IDEs (Google Antigravity, Claude Code, Cursor, Cline) with the **Pi Coding Agent (`pi`)** running against local or free OpenAI-compatible LLMs (Ollama, self-hosted OpenAI-compatible servers, NVIDIA NIM, OpenRouter).

### The Core Pattern: Lead Architect + Worker + Verifier
1. **Lead Architect (Primary AI):** Formulates concise high-level intent briefs (target files, goals, invariants, verification command) instead of generating boilerplate inline.
2. **Agent 1 — Pi Worker (`pi_run_task`):** Runs `pi` in headless mode inside an isolated git worktree (`.pi/worktrees/<task-id>`), edits files, and captures git diffs.
3. **Deterministic Verification (`src/verify.ts`):** Runs detected npm checks (`test`, `typecheck`/`build`, `lint`) and any `PI_VERIFY_COMMAND` before invoking the reviewer.
4. **Agent 2 — Reviewer & QA Verifier (`pi_review_task`):** Requests a structured JSON review verdict and fails closed (`NEEDS_REVISION`) if output is malformed, incomplete, non-compliant, or contains `CRITICAL`/`IMPORTANT` issues. Bounded retries (`PI_MAX_ITERATIONS`, max 3) feed findings back into the worker.

---

## 2. High-Level System Architecture

```text
┌────────────────────────────────────────────────────────────────────────┐
│                        IDE HOST LAYER (Frontier)                       │
│     Google Antigravity  •  Claude Code / Desktop  •  Cursor  •  Cline  │
└───────────────────────────────────┬────────────────────────────────────┘
                                    │ JSON-RPC over stdio
                                    ▼
┌────────────────────────────────────────────────────────────────────────┐
│                      PI-AGENT-MCP SERVER ENGINE                        │
│                                                                        │
│   ┌──────────────────┐  ┌──────────────────┐  ┌──────────────────┐     │
│   │   pi_run_task    │  │  pi_review_task  │  │   pi_web_* / UI  │     │
│   │ Runner & Retries │  │ Checks & Verdict │  │ Port 7081 (SSE)  │     │
│   └────────┬─────────┘  └──────────────────┘  └──────────────────┘     │
│            │                                                           │
│            ├──────────────────────────┬──────────────────────────┐     │
│            ▼                          ▼                          ▼     │
│   ┌──────────────────┐       ┌──────────────────┐       ┌────────────┐ │
│   │  Git Worktrees   │       │  Task Store      │       │  pi-live   │ │
│   │ (.pi/worktrees/) │       │  (tasks.json)    │       │  CLI Tool  │ │
│   └──────────────────┘       └──────────────────┘       └────────────┘ │
└───────────────────────────────────┬────────────────────────────────────┘
                                    │ Spawns headless child process
                                    ▼
┌────────────────────────────────────────────────────────────────────────┐
│                       PI CODING AGENT (`pi`)                           │
│                  `pi --print --no-session --model ...`                 │
└───────────────────────────────────┬────────────────────────────────────┘
                                    │ OpenAI-compatible API
                                    ▼
┌────────────────────────────────────────────────────────────────────────┐
│            MODEL BACKENDS (Ollama • Custom Server • NIM • OR)          │
└────────────────────────────────────────────────────────────────────────┘
```

---

## 3. End-to-End Execution Flow

```mermaid
sequenceDiagram
    autonumber
    actor User as Developer
    participant Architect as Lead Architect (Primary AI)
    participant MCP as Pi-Agent-MCP
    participant WT as Git Worktree (.pi/worktrees/<id>)
    participant Pi as Pi Worker (pi)
    participant Verify as Deterministic Checks
    participant Review as Reviewer (pi_review_task)

    User->>Architect: "Migrate auth form from MUI to shadcn/ui"
    Architect->>MCP: pi_run_task(cwd, task, provider, model)
    MCP->>WT: Validate workspace + create detached worktree
    MCP->>MCP: Persist task state (RUNNING) + snapshot baseline
    MCP->>Pi: Spawn pi --print --no-session --model <model> <task>
    Pi-->>MCP: Stream stdout/stderr -> SSE log_delta events
    MCP->>WT: Compute git diff (committed + staged + unstaged)
    MCP->>Verify: Run npm checks / PI_VERIFY_COMMAND
    alt Verification passed
        MCP->>Review: Evaluate diff against brief (structured JSON)
        Review-->>MCP: APPROVED or NEEDS_REVISION
    else Verification failed
        MCP->>MCP: Record check failures for retry or exit FAILED
    end
    MCP->>MCP: Persist final state (APPROVED removes worktree; failed/cancelled retain it)
    MCP-->>Architect: Return PiTaskResult (diff, verification, review, status)
```

---

## 4. Folder Structure Guide

```text
.
├── .github/workflows/
│   ├── ci.yml                      # CI matrix (Ubuntu & macOS, Node 20 & 22): lint, format, build, test
│   └── publish.yml                 # Automated npm publish on GitHub release creation
├── bin/
│   ├── pi-live                     # Shell wrapper for live terminal streaming
│   └── pi-stream.js                # ANSI terminal renderer for pi-live
├── docs/                           # Design specs and implementation plans
├── integrations/
│   ├── antigravity/                # pi-worker.md, reviewer-worker.md, AGENTS.md, pi-orchestration skill
│   ├── claude/                     # CLAUDE.md and claude_desktop_config.json
│   ├── cline/                      # cline_mcp_settings.json
│   └── cursor/                     # .cursorrules and mcp.json
├── scripts/
│   └── setup.sh                    # Automated local build and Antigravity setup script
├── src/
│   ├── doctor.ts                   # Binary and provider reachability health checks
│   ├── git.ts                      # Git root detection, multi-repo snapshotting, diff calculation
│   ├── mcp.ts                      # MCP stdio server, pi_* tools, deprecated dsh_* aliases
│   ├── pi-bin.ts                   # `pi` binary resolver (PI_BIN / PATH) with caching
│   ├── pi-config.ts                # Loader/writer for ~/.pi/agent/{models,settings,auth}.json
│   ├── providers.ts                # Provider presets, dynamic merge, strict resolution
│   ├── review.ts                   # Review prompt builder, fail-closed JSON parser, LLM call
│   ├── runner.ts                   # Worktree execution, retries, cancellation, event emission
│   ├── security.ts                 # Environment variable sanitization helper
│   ├── task-store.ts               # Locked atomic JSON task store (~/.pi-agent-mcp/tasks.json)
│   ├── types.ts                    # Shared TypeScript interfaces (+ deprecated Dsh* types)
│   ├── verify.ts                   # Deterministic npm verification pipeline
│   ├── web-html.ts                 # Obsidian dark-mode dashboard HTML/CSS/JS SPA
│   ├── web.ts                      # Native HTTP + SSE dashboard server & daemon manager (port 7081)
│   └── worktree.ts                 # Detached .pi/worktrees/<task-id> lifecycle management
├── tests/                          # Vitest unit and integration tests
├── .env.example                    # Documented environment variables with safe placeholders
├── .gitignore
├── ARCHITECTURE.md                 # This document
├── CHANGELOG.md                    # Release and notable-change history
├── eslint.config.js                # ESLint flat config
├── .prettierrc                     # Prettier configuration
├── package.json
├── README.md
├── SECURITY.md                     # Trust boundaries and security configuration notes
├── tsconfig.json
└── vitest.config.ts
```

---

## 5. Tool Reference

| Tool Name | Deprecated Alias | Output | Description |
| :--- | :--- | :--- | :--- |
| `pi_run_task` | `dsh_run_task` | `PiTaskResult` | Runs `pi` in an isolated `.pi/worktrees/<task-id>` worktree with verification, retries, and review. |
| `pi_doctor` | `dsh_doctor` | `PiDoctorReport` | Checks `pi` binary availability and provider endpoint reachability. |
| `pi_list_providers` | — | Provider list | Returns configured providers without API keys. |
| `pi_cancel_task` | `dsh_cancel_task` | Cancellation status | Sends `SIGTERM` (then `SIGKILL` fallback) to an active task. |
| `pi_list_active_tasks` | `dsh_list_active_tasks` | Active task list | Lists running workers and elapsed time. |
| `pi_review_task` | `dsh_review_task` | `PiReviewResult` | Runs verification and requests a fail-closed structured review verdict. |
| `pi_web_start` | `dsh_web_start` | `PiWebStatus` | Starts the dashboard daemon (default port `7081`). |
| `pi_web_status` | `dsh_web_status` | `PiWebStatus` | Reports dashboard status, PID, and active task count. |
| `pi_web_stop` | `dsh_web_stop` | Status object | Stops the dashboard process listening on the specified port. |

Legacy `dsh_*` aliases emit a one-time deprecation warning on `stderr` and are slated for removal in the next release.

---

## 6. Model Backends & Security

- Providers are resolved from `~/.pi/agent/models.json`, `~/.pi/agent/settings.json`, and environment variables listed in [`.env.example`](./.env.example).
- No private server endpoint is embedded in runtime defaults or sample configs.
- See [SECURITY.md](./SECURITY.md) for workspace allowlist (`PI_WORKSPACE_ROOTS`), worktree isolation, child-process environment handling, and Web UI token guidance (`PI_WEB_TOKEN`).
