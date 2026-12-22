# Benchmarks & Reviewer Quality Audits

Reproducible measurement suite for `pi-agent-mcp`. No numbers are fabricated or hard-coded — run the commands below against your real configured providers and commit the generated Markdown tables when publishing results.

## Contents
- `tasks.json` — **20** self-contained ESM coding tasks across 5 categories (`bug-fix`, `refactor`, `security`, `algorithm`, `migration`), each with a starting fixture and known-good `check.mjs`.
- `reviewer-audit.json` — **6** deliberately planted-bug diffs (`off-by-one`, `swallowed-error`, `command-injection`, `inverted-auth-guard`, `broken-invariant`, `silent-truncation`) used to measure reviewer false-approval rate.

## Usage

### 1. Validate Fixtures (CI-safe, zero LLM calls)
```bash
npm run benchmark -- --mode dry-run
```
Confirms every benchmark task starts in a failing state and every planted-bug audit case is valid.

### 2. Benchmark a Worker Model
```bash
npm run benchmark -- --mode worker \
  --provider ollama \
  --model qwen2.5-coder:32b \
  --out benchmarks/results/ollama-qwen32b.json
```
Pass `--limit 5` for a quick smoke run or `--max-iterations 3` to allow up to 3 repair rounds.

### 3. Audit Reviewer Quality (False-Approval Rate)
```bash
npm run benchmark -- --mode reviewer-audit \
  --provider nvidia-nim \
  --model nvidia/nemotron-3.5-lightning-30b-a3b \
  --out benchmarks/results/reviewer-nemotron.json
```
Lower `falseApprovalRate` (higher `catchRate`) is better.

### 4. Compare Multiple Runs
```bash
npm run benchmark -- --mode compare \
  --results benchmarks/results/ollama-qwen32b.json,benchmarks/results/nim-nemotron.json
```

## Published Model Comparison Template

| Provider | Model | Tasks | Pass Rate | Approval Rate | Avg Repairs | Avg Time | Est. Tokens Saved |
| :--- | :--- | ---: | ---: | ---: | ---: | ---: | ---: |
| *(run live benchmark to populate)* | — | — | — | — | — | — | — |

*(Token savings are estimated transparently as `max(0, ceil((diffChars + outputChars) / 4) - ceil(briefChars / 4))`.)*
