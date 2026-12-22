import http from "node:http";
import https from "node:https";
import { diffWorkerChanges, snapshotGit } from "./git.js";
import { runVerificationPipeline } from "./verify.js";
import { resolveProvider, validateEndpointOverride } from "./providers.js";
import type { PiReviewOptions, PiReviewResult } from "./types.js";

export function formatPiReviewPrompt(options: PiReviewOptions): string {
  return `You are an expert code reviewer and QA verifier.\nAudit this change against the architect's intent brief.\n\n## ARCHITECT BRIEF:\n${options.brief}\n\n## GIT DIFF UNDER REVIEW:\n${options.diff || "None"}\n\nReturn ONLY valid JSON matching this schema:\n{\n  "verdict": "APPROVED" | "NEEDS_REVISION",\n  "summary": "1-3 sentence evaluation",\n  "specCompliance": { "compliant": boolean, "missingRequirements": string[], "unrequestedChanges": string[] },\n  "qualityAudit": { "issues": [{ "severity": "CRITICAL" | "IMPORTANT" | "MINOR", "description": string, "file": string }], "strengths": string[] }\n}\nApproval is allowed only when the schema is complete, specCompliance.compliant is true, verdict is APPROVED, and there are no CRITICAL or IMPORTANT issues.`;
}

function validStringArray(value: unknown): value is string[] {
  return Array.isArray(value) && value.every((item) => typeof item === "string");
}

export function parsePiReviewVerdict(rawText: string): PiReviewResult {
  const failClosed = (summary: string): PiReviewResult => ({
    verdict: "NEEDS_REVISION",
    summary: summary || "Invalid reviewer response; approval is blocked.",
    diffInspected: "",
    specCompliance: { compliant: false, missingRequirements: [], unrequestedChanges: [] },
    qualityAudit: {
      issues: [
        {
          severity: "CRITICAL",
          description: "Reviewer response did not satisfy the required structured schema.",
          file: "",
        },
      ],
      strengths: [],
    },
  });
  try {
    const parsed = JSON.parse(rawText.trim());
    if (!parsed || typeof parsed !== "object")
      return failClosed("Reviewer returned a non-object response.");
    if (!["APPROVED", "NEEDS_REVISION"].includes(parsed.verdict))
      return failClosed("Reviewer returned an invalid verdict.");
    if (typeof parsed.summary !== "string" || !parsed.summary.trim())
      return failClosed("Reviewer response is missing summary.");
    if (
      !parsed.specCompliance ||
      typeof parsed.specCompliance.compliant !== "boolean" ||
      !validStringArray(parsed.specCompliance.missingRequirements) ||
      !validStringArray(parsed.specCompliance.unrequestedChanges)
    )
      return failClosed("Reviewer response has incomplete specCompliance data.");
    if (
      !parsed.qualityAudit ||
      !validStringArray(parsed.qualityAudit.strengths) ||
      !Array.isArray(parsed.qualityAudit.issues)
    )
      return failClosed("Reviewer response has incomplete qualityAudit data.");
    const issues = parsed.qualityAudit.issues;
    if (
      issues.some(
        (issue: any) =>
          !issue ||
          typeof issue.description !== "string" ||
          !["CRITICAL", "IMPORTANT", "MINOR"].includes(issue.severity)
      )
    )
      return failClosed("Reviewer response contains invalid quality issue entries.");
    const blocking = issues.some(
      (issue: any) => issue.severity === "CRITICAL" || issue.severity === "IMPORTANT"
    );
    return {
      verdict:
        parsed.verdict === "APPROVED" && parsed.specCompliance.compliant && !blocking
          ? "APPROVED"
          : "NEEDS_REVISION",
      summary: parsed.summary,
      diffInspected: "",
      specCompliance: parsed.specCompliance,
      qualityAudit: { issues, strengths: parsed.qualityAudit.strengths },
    };
  } catch {
    return failClosed("Reviewer returned malformed JSON; approval is blocked.");
  }
}

export async function runPiReview(
  options: PiReviewOptions & { endpoint?: string; apiKey?: string }
): Promise<PiReviewResult> {
  const { cwd, testCommand } = options;
  let effectiveDiff = options.diff;
  let diffTruncated = Boolean(options.diffTruncated);
  if (effectiveDiff === undefined) {
    const snapshot = snapshotGit(cwd);
    const diffResult = diffWorkerChanges(cwd, snapshot);
    effectiveDiff = diffResult.rawDiff || diffResult.diffSummary;
    diffTruncated = diffResult.diffTruncated;
  }

  const verification = options.skipVerification
    ? { passed: true, checks: [] }
    : await runVerificationPipeline(cwd, {
        commands: testCommand
          ? [{ name: "requested", command: testCommand, required: true }]
          : process.env.PI_VERIFY_DEFAULTS === "true"
            ? undefined
            : [],
      });

  if (diffTruncated) {
    const truncatedResult: PiReviewResult = {
      verdict: "NEEDS_REVISION",
      summary:
        "Diff exceeded review size limit and was truncated; approval is blocked until reviewed in smaller changes.",
      diffInspected: (effectiveDiff || "").slice(0, 4000),
      specCompliance: { compliant: false, missingRequirements: [], unrequestedChanges: [] },
      qualityAudit: {
        issues: [
          {
            severity: "CRITICAL",
            description:
              "Diff was truncated before review. Split the task or raise PI_MAX_REVIEW_DIFF_CHARS so every changed line is audited.",
            file: "",
          },
        ],
        strengths: [],
      },
      verification,
    };
    if (testCommand && verification.checks[0]) {
      truncatedResult.testResults = {
        command: testCommand,
        passed: verification.checks[0].passed,
        output: `${verification.checks[0].stdout}\n${verification.checks[0].stderr}`
          .trim()
          .slice(0, 4000),
      };
    }
    return truncatedResult;
  }

  const provider = resolveProvider(options.provider);
  const { baseUrl: endpoint, allowProviderApiKey } = validateEndpointOverride(
    options.endpoint,
    provider
  );
  const model = options.model || provider.defaultModel;
  const prompt = formatPiReviewPrompt({ ...options, diff: effectiveDiff });
  let reviewResponse = "";

  if (verification.passed) {
    try {
      const parsedUrl = new URL(`${endpoint.replace(/\/+$/, "")}/chat/completions`);
      const client = parsedUrl.protocol === "https:" ? https : http;
      const body = JSON.stringify({
        model,
        messages: [{ role: "user", content: prompt }],
        temperature: 0.1,
      });
      const authVal = options.apiKey || (allowProviderApiKey ? provider.apiKey : undefined);
      const authHeader =
        (allowProviderApiKey ? provider.authHeader : undefined) ||
        (authVal ? `Bearer ${authVal}` : undefined);

      reviewResponse = await new Promise<string>((resolve, reject) => {
        const req = client.request(
          parsedUrl,
          {
            method: "POST",
            headers: {
              "Content-Type": "application/json",
              "Content-Length": Buffer.byteLength(body),
              ...(authHeader ? { Authorization: authHeader } : {}),
            },
            timeout: 45000,
          },
          (res) => {
            let data = "";
            res.on("data", (chunk) => (data += chunk));
            res.on("end", () => {
              if (!res.statusCode || res.statusCode < 200 || res.statusCode >= 300)
                return reject(new Error(`Review provider returned HTTP ${res.statusCode}`));
              try {
                resolve(JSON.parse(data).choices?.[0]?.message?.content || "");
              } catch {
                resolve("");
              }
            });
          }
        );
        req.on("error", reject);
        req.on("timeout", () => {
          req.destroy();
          reject(new Error("Review request timed out"));
        });
        req.write(body);
        req.end();
      });
    } catch {
      reviewResponse = "";
    }
  }

  const result = parsePiReviewVerdict(reviewResponse);
  result.diffInspected = (effectiveDiff || "").slice(0, 4000);
  result.verification = verification;
  if (testCommand && verification.checks[0]) {
    result.testResults = {
      command: testCommand,
      passed: verification.checks[0].passed,
      output: `${verification.checks[0].stdout}\n${verification.checks[0].stderr}`
        .trim()
        .slice(0, 4000),
    };
  }
  if (!verification.passed) {
    result.verdict = "NEEDS_REVISION";
    result.summary = `Deterministic verification failed. ${result.summary}`;
  }
  return result;
}

/** @deprecated Use `formatPiReviewPrompt`. Will be removed in the next release. */
export const formatReviewPrompt = formatPiReviewPrompt;
/** @deprecated Use `parsePiReviewVerdict`. Will be removed in the next release. */
export const parseReviewVerdict = parsePiReviewVerdict;
/** @deprecated Use `runPiReview`. Will be removed in the next release. */
export const runDshReview = runPiReview;
