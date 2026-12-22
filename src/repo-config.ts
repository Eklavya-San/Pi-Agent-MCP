import { existsSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { z } from "zod";

const verifyCommandSchema = z.object({
  name: z.string().min(1),
  command: z.string().min(1),
  required: z.boolean().optional(),
});

const repoConfigSchema = z
  .object({
    verify: z.array(verifyCommandSchema).optional(),
    maxIterations: z.number().int().min(1).max(3).optional(),
    timeoutMs: z.number().int().min(1000).max(7_200_000).optional(),
    maxOutputBytes: z
      .number()
      .int()
      .min(1024)
      .max(100 * 1024 * 1024)
      .optional(),
    maxTokensEstimate: z.number().int().min(100).max(10_000_000).optional(),
  })
  .strict();

export type RepoVerifyCommand = z.infer<typeof verifyCommandSchema>;
export type RepoConfig = z.infer<typeof repoConfigSchema>;

export const REPO_CONFIG_FILENAME = ".pi-agent.json";

/**
 * Loads and validates an optional `.pi-agent.json` file from `cwd`.
 * Returns `null` when absent; throws a clear error when malformed.
 */
export function loadRepoConfig(cwd: string): RepoConfig | null {
  const configPath = join(cwd, REPO_CONFIG_FILENAME);
  if (!existsSync(configPath)) return null;

  let parsed: unknown;
  try {
    parsed = JSON.parse(readFileSync(configPath, "utf-8"));
  } catch (err: any) {
    throw new Error(`Invalid JSON in ${REPO_CONFIG_FILENAME}: ${err?.message || String(err)}`, {
      cause: err,
    });
  }

  const result = repoConfigSchema.safeParse(parsed);
  if (!result.success) {
    const details = result.error.issues
      .map((issue) => `${issue.path.join(".") || "<root>"}: ${issue.message}`)
      .join("; ");
    throw new Error(`Invalid ${REPO_CONFIG_FILENAME} schema: ${details}`);
  }

  return result.data;
}
