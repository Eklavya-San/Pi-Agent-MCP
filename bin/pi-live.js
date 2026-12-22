#!/usr/bin/env node
/**
 * pi-live.js: Cross-platform CLI wrapper for running Pi with live streaming output.
 * Works identically on macOS, Linux, and Windows.
 */

import { spawn } from "node:child_process";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

const SCRIPT_DIR = dirname(fileURLToPath(import.meta.url));
const STREAMER = join(SCRIPT_DIR, "pi-stream.js");

const USAGE =
  'Usage: pi-live [--cwd <path>] [--model <model>] [--provider <provider>] "<task prompt>"\n';

const DEFAULT_MODELS = {
  freetoken: "freetoken/Qwen3.6-35B-A3B-NVFP4",
  "nvidia-nim": "nvidia-nim/nvidia/nemotron-3.5-lightning-30b-a3b",
  ollama: "ollama/qwen2.5-coder:32b",
  openrouter: "openrouter/qwen/qwen3-coder",
};

const rawArgs = process.argv.slice(2);
let cwd = process.cwd();
let model = "";
let provider = "ollama";
const taskParts = [];

for (let i = 0; i < rawArgs.length; i++) {
  const arg = rawArgs[i];
  if (arg === "-h" || arg === "--help") {
    process.stdout.write(USAGE);
    process.exit(1);
  } else if (arg === "--cwd" && i + 1 < rawArgs.length) {
    cwd = rawArgs[++i];
  } else if (arg === "--model" && i + 1 < rawArgs.length) {
    model = rawArgs[++i];
  } else if (arg === "--provider" && i + 1 < rawArgs.length) {
    provider = rawArgs[++i];
  } else {
    taskParts.push(arg);
  }
}

const task = taskParts.join(" ").trim();
if (!task) {
  process.stdout.write(USAGE);
  process.exit(1);
}

const extraArgs = [];
if (model) {
  extraArgs.push("--model", model);
} else if (DEFAULT_MODELS[provider]) {
  extraArgs.push("--model", DEFAULT_MODELS[provider]);
}

const child = spawn(process.execPath, [STREAMER, ...extraArgs, "--no-session", task], {
  cwd,
  stdio: "inherit",
  env: process.env,
});

child.on("close", (code) => {
  process.exit(code ?? 0);
});

child.on("error", (err) => {
  process.stderr.write(`Failed to launch pi-stream.js: ${err.message}\n`);
  process.exit(1);
});
