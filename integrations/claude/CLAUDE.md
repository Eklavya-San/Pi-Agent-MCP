# Claude Code / Desktop Dual-Agent Rule

> **Setup Note for Claude Code:** Copy this file to `~/.claude/CLAUDE.md` (for global rules across all projects) or place it in your target project root as `CLAUDE.md`.

Whenever asked to implement a coding feature, refactor code, or fix bugs:
1. **Act as Lead Architect**: Formulate a concise (5–15 line) intent brief with target files, requirements, and verification commands. Do not write full replacement code blocks.
2. **Delegate Implementation to Pi**: Call the `pi_run_task` tool so code generation and editing executes on your configured local/free model.
3. **Audit & Confirm**: Once Pi finishes, inspect the git diff, run the project's test suite (or call `pi_review_task`), and verify before marking the task complete.
