#!/usr/bin/env node
import { fileURLToPath } from "url";
import { readFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { Server } from "@modelcontextprotocol/sdk/server/index.js";
import { StdioServerTransport } from "@modelcontextprotocol/sdk/server/stdio.js";
import { CallToolRequestSchema, ListToolsRequestSchema } from "@modelcontextprotocol/sdk/types.js";
import {
  applyTaskWorktree,
  cancelPiTask,
  discardTaskWorktree,
  listActiveTasks,
  runPiTask,
} from "./runner.js";
import { runPiDoctor } from "./doctor.js";
import { listProviders } from "./providers.js";
import { runPiReview } from "./review.js";
import { getWebStatus, startWebUi, stopWebUi } from "./web.js";

export const TOOLS = [
  {
    name: "pi_run_task",
    description:
      "Dispatch an autonomous coding task to the Pi Coding Agent in headless mode inside an isolated git worktree (.pi/worktrees/<task-id>). Runs verification checks and fail-closed review, retains the worktree, and returns worktreePath, diff, and warnings for explicit pi_apply_task or pi_discard_task.",
    inputSchema: {
      type: "object",
      properties: {
        cwd: {
          type: "string",
          description: "Absolute path to repository/workspace.",
        },
        task: {
          type: "string",
          description: "Clear explicit instructions for the task.",
        },
        provider: {
          type: "string",
          description: "Optional inference provider (freetoken, nvidia-nim, ollama, openrouter).",
        },
        model: {
          type: "string",
          description: "Optional model override.",
        },
        timeoutMs: {
          type: "number",
          description: "Max execution time in milliseconds (default: 30 minutes).",
        },
        verbose: {
          type: "boolean",
          description: "Include raw stdout/stderr in output.",
        },
      },
      required: ["cwd", "task"],
    },
  },
  {
    name: "pi_doctor",
    description:
      "Health-check the Pi Coding Agent environment. Checks 'pi' binary installation and tests connectivity across configured providers (FreeToken, NVIDIA NIM, Ollama, OpenRouter).",
    inputSchema: {
      type: "object",
      properties: {},
    },
  },
  {
    name: "pi_list_providers",
    description:
      "List all configured inference providers (FreeToken, NVIDIA NIM, Ollama, OpenRouter) with their base URLs, default models, and auth requirements.",
    inputSchema: {
      type: "object",
      properties: {},
    },
  },
  {
    name: "pi_cancel_task",
    description: "Terminate an active Pi Coding Agent task process by taskId.",
    inputSchema: {
      type: "object",
      properties: {
        taskId: {
          type: "string",
          description: "ID of the task to terminate.",
        },
      },
      required: ["taskId"],
    },
  },
  {
    name: "pi_list_active_tasks",
    description: "List currently running Pi tasks with their duration and workspace.",
    inputSchema: {
      type: "object",
      properties: {},
    },
  },
  {
    name: "pi_review_task",
    description:
      "Automated code review and QA verification tool for dual-agent workflows. Inspects git diffs, executes test suites, and queries the configured local/free model for a structured evaluation of architectural intent compliance and code quality.",
    inputSchema: {
      type: "object",
      properties: {
        cwd: {
          type: "string",
          description: "Absolute path to repository/workspace.",
        },
        brief: {
          type: "string",
          description: "Architectural intent or task description to audit the changes against.",
        },
        diff: {
          type: "string",
          description:
            "Optional explicit git diff string. If omitted, diff is automatically computed from git status/HEAD.",
        },
        testCommand: {
          type: "string",
          description:
            "Optional test or build command to execute for automated QA verification (e.g. 'npm test').",
        },
        provider: {
          type: "string",
          description: "Optional provider override for the review evaluator.",
        },
        model: {
          type: "string",
          description: "Optional model override for the review evaluator.",
        },
      },
      required: ["cwd", "brief"],
    },
  },
  {
    name: "pi_apply_task",
    description:
      "Apply changes (tracked diffs and new untracked files) from a retained task worktree into the primary working tree and remove the worktree.",
    inputSchema: {
      type: "object",
      properties: {
        taskId: {
          type: "string",
          description: "ID of the task whose worktree should be applied.",
        },
        force: {
          type: "boolean",
          description: "Allow applying even when the primary working tree has uncommitted changes.",
        },
      },
      required: ["taskId"],
    },
  },
  {
    name: "pi_discard_task",
    description:
      "Remove a retained task worktree without applying its changes and mark the task discarded.",
    inputSchema: {
      type: "object",
      properties: {
        taskId: {
          type: "string",
          description: "ID of the task whose worktree should be discarded.",
        },
      },
      required: ["taskId"],
    },
  },
  {
    name: "pi_web_start",
    description:
      "Start the Pi Agent visual Web UI dashboard companion in the background as a detached daemon (default port: 7081).",
    inputSchema: {
      type: "object",
      properties: {
        port: {
          type: "number",
          description: "Optional port number to bind the Web UI dashboard (default: 7081).",
        },
      },
    },
  },
  {
    name: "pi_web_status",
    description:
      "Inspect the running status and health of the Pi Agent visual Web UI dashboard companion.",
    inputSchema: {
      type: "object",
      properties: {
        port: {
          type: "number",
          description: "Optional port number to inspect (default: 7081).",
        },
      },
    },
  },
  {
    name: "pi_web_stop",
    description: "Stop the running Pi Agent visual Web UI dashboard companion daemon process.",
    inputSchema: {
      type: "object",
      properties: {
        port: {
          type: "number",
          description: "Optional port number of the Web UI dashboard to stop (default: 7081).",
        },
      },
    },
  },
  // Deprecated DSH compatibility aliases (kept for one release, then removed)
  {
    name: "dsh_run_task",
    description:
      "[DEPRECATED — use pi_run_task; will be removed in the next release] Dispatch an autonomous coding task to the Pi Coding Agent in headless mode.",
    inputSchema: {
      type: "object",
      properties: {
        cwd: {
          type: "string",
          description: "Absolute path to repository/workspace.",
        },
        task: {
          type: "string",
          description: "Clear explicit instructions for the task.",
        },
        provider: {
          type: "string",
          description: "Optional inference provider (freetoken, nvidia-nim, ollama, openrouter).",
        },
        model: {
          type: "string",
          description: "Optional model override.",
        },
        timeoutMs: {
          type: "number",
          description: "Max execution time in milliseconds (default: 30 minutes).",
        },
        verbose: {
          type: "boolean",
          description: "Include raw stdout/stderr in output.",
        },
      },
      required: ["cwd", "task"],
    },
  },
  {
    name: "dsh_doctor",
    description:
      "[DEPRECATED — use pi_doctor; will be removed in the next release] Health-check the Pi Coding Agent environment.",
    inputSchema: {
      type: "object",
      properties: {},
    },
  },
  {
    name: "dsh_cancel_task",
    description:
      "[DEPRECATED — use pi_cancel_task; will be removed in the next release] Terminate an active task process by taskId.",
    inputSchema: {
      type: "object",
      properties: {
        taskId: {
          type: "string",
          description: "ID of the task to terminate.",
        },
      },
      required: ["taskId"],
    },
  },
  {
    name: "dsh_list_active_tasks",
    description:
      "[DEPRECATED — use pi_list_active_tasks; will be removed in the next release] List currently running tasks with their duration and workspace.",
    inputSchema: {
      type: "object",
      properties: {},
    },
  },
  {
    name: "dsh_review_task",
    description:
      "[DEPRECATED — use pi_review_task; will be removed in the next release] Automated code review and QA verification tool for dual-agent workflows.",
    inputSchema: {
      type: "object",
      properties: {
        cwd: {
          type: "string",
          description: "Absolute path to repository/workspace.",
        },
        brief: {
          type: "string",
          description: "Architectural intent or task description to audit the changes against.",
        },
        diff: {
          type: "string",
          description:
            "Optional explicit git diff string. If omitted, diff is automatically computed from git status/HEAD.",
        },
        testCommand: {
          type: "string",
          description:
            "Optional test or build command to execute for automated QA verification (e.g. 'npm test').",
        },
        provider: {
          type: "string",
          description: "Optional provider override for the review evaluator.",
        },
        model: {
          type: "string",
          description: "Optional model override for the review evaluator.",
        },
      },
      required: ["cwd", "brief"],
    },
  },
  {
    name: "dsh_web_start",
    description:
      "[DEPRECATED — use pi_web_start; will be removed in the next release] Start the Web UI dashboard companion in background daemon mode.",
    inputSchema: {
      type: "object",
      properties: {
        port: {
          type: "number",
          description: "Optional port number to bind (default: 7081).",
        },
      },
    },
  },
  {
    name: "dsh_web_status",
    description:
      "[DEPRECATED — use pi_web_status; will be removed in the next release] Inspect the running status of the Web UI companion.",
    inputSchema: {
      type: "object",
      properties: {
        port: {
          type: "number",
          description: "Optional port number to inspect (default: 7081).",
        },
      },
    },
  },
  {
    name: "dsh_web_stop",
    description:
      "[DEPRECATED — use pi_web_stop; will be removed in the next release] Stop the running Web UI companion process.",
    inputSchema: {
      type: "object",
      properties: {
        port: {
          type: "number",
          description: "Optional port number to stop (default: 7081).",
        },
      },
    },
  },
];

const PACKAGE_VERSION: string = (() => {
  try {
    const pkgPath = join(dirname(fileURLToPath(import.meta.url)), "..", "package.json");
    return JSON.parse(readFileSync(pkgPath, "utf-8")).version || "0.0.0";
  } catch {
    return "0.0.0";
  }
})();

export const server = new Server(
  {
    name: "pi-agent-mcp",
    version: PACKAGE_VERSION,
  },
  {
    capabilities: {
      tools: {},
    },
  }
);

server.setRequestHandler(ListToolsRequestSchema, async () => {
  return { tools: TOOLS };
});

const DEPRECATED_TOOL_ALIASES: Record<string, string> = {
  dsh_run_task: "pi_run_task",
  dsh_doctor: "pi_doctor",
  dsh_cancel_task: "pi_cancel_task",
  dsh_list_active_tasks: "pi_list_active_tasks",
  dsh_review_task: "pi_review_task",
  dsh_web_start: "pi_web_start",
  dsh_web_status: "pi_web_status",
  dsh_web_stop: "pi_web_stop",
};
const warnedAliases = new Set<string>();

server.setRequestHandler(CallToolRequestSchema, async (request) => {
  const { name, arguments: args } = request.params;
  const replacement = DEPRECATED_TOOL_ALIASES[name];
  if (replacement && !warnedAliases.has(name)) {
    warnedAliases.add(name);
    process.stderr.write(
      `Warning: MCP tool '${name}' is deprecated and will be removed in the next release. Use '${replacement}' instead.\n`
    );
  }

  try {
    switch (name) {
      case "pi_run_task":
      case "dsh_run_task": {
        const { cwd, task, provider, model, endpoint, apiKey, timeoutMs, verbose } = (args ||
          {}) as any;
        if (!cwd || !task) {
          throw new Error("Missing required arguments 'cwd' and 'task'.");
        }
        const result = await runPiTask({
          cwd,
          task,
          provider,
          model,
          timeoutMs,
          verbose,
          ...(endpoint ? { endpoint } : {}),
          ...(apiKey ? { apiKey } : {}),
        } as any);
        return {
          content: [
            {
              type: "text",
              text: JSON.stringify(result, null, 2),
            },
          ],
        };
      }

      case "pi_doctor":
      case "dsh_doctor": {
        const report = await runPiDoctor();
        return {
          content: [
            {
              type: "text",
              text: JSON.stringify(report, null, 2),
            },
          ],
        };
      }

      case "pi_list_providers": {
        const providers = listProviders();
        return {
          content: [
            {
              type: "text",
              text: JSON.stringify({ count: providers.length, providers }, null, 2),
            },
          ],
        };
      }

      case "pi_cancel_task":
      case "dsh_cancel_task": {
        const { taskId } = (args || {}) as any;
        if (!taskId) {
          throw new Error("Missing required argument 'taskId'.");
        }
        const cancelled = cancelPiTask(taskId);
        return {
          content: [
            {
              type: "text",
              text: JSON.stringify(
                {
                  taskId,
                  cancelled,
                  message: cancelled
                    ? `Task ${taskId} was terminated successfully.`
                    : `Task ${taskId} not found or already completed.`,
                },
                null,
                2
              ),
            },
          ],
        };
      }

      case "pi_list_active_tasks":
      case "dsh_list_active_tasks": {
        const tasks = listActiveTasks();
        return {
          content: [
            {
              type: "text",
              text: JSON.stringify({ count: tasks.length, tasks }, null, 2),
            },
          ],
        };
      }

      case "pi_review_task":
      case "dsh_review_task": {
        const { cwd, brief, diff, testCommand, provider, model, endpoint } = (args || {}) as any;
        if (!cwd || !brief) {
          throw new Error("Missing required arguments 'cwd' and 'brief'.");
        }
        const result = await runPiReview({
          cwd,
          brief,
          diff,
          testCommand,
          provider,
          model,
          endpoint,
        });
        return {
          content: [
            {
              type: "text",
              text: JSON.stringify(result, null, 2),
            },
          ],
        };
      }

      case "pi_apply_task": {
        const { taskId, force } = (args || {}) as any;
        if (!taskId) {
          throw new Error("Missing required argument 'taskId'.");
        }
        const result = applyTaskWorktree(taskId, Boolean(force));
        return {
          content: [
            {
              type: "text",
              text: JSON.stringify(result, null, 2),
            },
          ],
        };
      }

      case "pi_discard_task": {
        const { taskId } = (args || {}) as any;
        if (!taskId) {
          throw new Error("Missing required argument 'taskId'.");
        }
        const result = discardTaskWorktree(taskId);
        return {
          content: [
            {
              type: "text",
              text: JSON.stringify(result, null, 2),
            },
          ],
        };
      }

      case "pi_web_start":
      case "dsh_web_start": {
        const { port } = (args || {}) as any;
        const status = await startWebUi(port);
        return {
          content: [
            {
              type: "text",
              text: JSON.stringify(status, null, 2),
            },
          ],
        };
      }

      case "pi_web_status":
      case "dsh_web_status": {
        const { port } = (args || {}) as any;
        const status = await getWebStatus(port);
        return {
          content: [
            {
              type: "text",
              text: JSON.stringify(status, null, 2),
            },
          ],
        };
      }

      case "pi_web_stop":
      case "dsh_web_stop": {
        const { port } = (args || {}) as any;
        const result = await stopWebUi(port);
        return {
          content: [
            {
              type: "text",
              text: JSON.stringify(result, null, 2),
            },
          ],
        };
      }

      default:
        throw new Error(`Unknown tool: ${name}`);
    }
  } catch (err: any) {
    return {
      content: [
        {
          type: "text",
          text: JSON.stringify({ error: err?.message || String(err) }, null, 2),
        },
      ],
      isError: true,
    };
  }
});

export async function runServer() {
  const transport = new StdioServerTransport();
  await server.connect(transport);
  process.stderr.write("Pi Agent MCP Server (pi-agent-mcp) running on stdio\n");
}

const isDirectRun = Boolean(
  process.argv[1] &&
  (process.argv[1] === fileURLToPath(import.meta.url) ||
    process.argv[1].endsWith("/mcp.js") ||
    process.argv[1].endsWith("/mcp.ts") ||
    process.argv[1].endsWith("pi-agent-mcp"))
);

if (isDirectRun) {
  runServer().catch((error) => {
    process.stderr.write(`Fatal error: ${error}\n`);
    process.exit(1);
  });
}
