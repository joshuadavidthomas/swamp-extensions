// SPDX-License-Identifier: MIT
/**
 * Reviews: what the agent is asked, and how its answer is read. The prompt and
 * the result follow `@swamp/agent-runner`'s `review`, so either can stand in
 * for the other.
 *
 * @module
 */
import { z } from "npm:zod@4";
import {
  JsonObject,
  type JsonRecord,
  type Review,
  ReviewSchema,
  type RunResult,
} from "./schemas.ts";

const text = { type: "string" };
const optional = (type: string) => ({ type: [type, "null"] });
const oneOf = (...values: string[]) => ({ type: "string", enum: values });
/** An object as OpenAI's strict mode wants it: every field is required. */
const object = (properties: JsonRecord): JsonRecord => ({
  type: "object",
  properties,
  required: Object.keys(properties),
  additionalProperties: false,
});

/** The answer's JSON Schema, for the agents that can be held to one. */
export const REVIEW_JSON_SCHEMA: JsonRecord = object({
  verdict: oneOf("pass", "fail"),
  body: text,
  findings: {
    type: "array",
    items: object({
      severity: oneOf("critical", "high", "medium", "low"),
      file: text,
      line: optional("integer"),
      description: text,
      example: optional("string"),
      suggestion: optional("string"),
    }),
  },
  highestSeverity: oneOf("critical", "high", "medium", "low", "none"),
});

const FORMAT = `{
  "verdict": "pass" or "fail",
  "body": "your full review formatted as markdown",
  "findings": [
    {
      "severity": "critical" | "high" | "medium" | "low",
      "file": "path/to/file.ts",
      "line": 42,
      "description": "what is wrong",
      "example": "concrete input or scenario that breaks it",
      "suggestion": "how to fix it"
    }
  ],
  "highestSeverity": "critical" | "high" | "medium" | "low" | "none"
}`;

/** What to review: a diff, or files of the code that the agent has. */
export interface Changes {
  diff?: string;
  files?: string[];
}

/** Build the prompt of a review from its instructions. */
export function reviewPrompt(
  instructions: string,
  { diff, files = [] }: Changes,
): string {
  const changes = diff !== undefined
    ? `DIFF (review these changes — do NOT review any other files):\n${diff}`
    : `CHANGED FILES (this is the complete list — do NOT review any other files):\n${
      files.join("\n")
    }`;
  return `${instructions.trimEnd()}

OUTPUT INSTRUCTIONS:
Answer with your review as one JSON object, and nothing before or after it:

${FORMAT}

Rules for the JSON:
- "verdict" must be "pass" if there are no critical or high severity findings, "fail" otherwise.
- "highestSeverity" must match the highest severity in findings, or "none" if findings is empty.
- "body" must be the full review formatted as markdown.
- Every finding must have at minimum: severity, file, and description.

${changes}`;
}

/** What a model writes for a field it leaves empty. */
const withoutNulls = z.preprocess(
  (value) =>
    JSON.parse(JSON.stringify(value), (_key, each) => each ?? undefined),
  ReviewSchema,
);

/** The last JSON object in a text that looks like a review. */
function findReview(source: string): Review | undefined {
  for (
    let start = source.lastIndexOf("{");
    start >= 0;
    start = start === 0 ? -1 : source.lastIndexOf("{", start - 1)
  ) {
    for (
      let end = source.lastIndexOf("}");
      end > start;
      end = source.lastIndexOf("}", end - 1)
    ) {
      const candidate = source.slice(start, end + 1);
      if (!candidate.includes('"verdict"')) break;
      let parsed;
      try {
        parsed = JsonObject.parse(JSON.parse(candidate));
      } catch {
        continue;
      }
      if ("verdict" in parsed) return withoutNulls.safeParse(parsed).data;
    }
  }
  return undefined;
}

const SEVERITIES = ["critical", "high", "medium", "low"] as const;

/**
 * The verdict and highest severity that the findings call for, whatever the
 * agent wrote: a review with a critical or high finding never passes.
 */
function consistent(review: Review): Review {
  const highestSeverity =
    SEVERITIES.find((severity) =>
      review.findings.some((finding) => finding.severity === severity)
    ) ?? "none";
  const blocking = highestSeverity === "critical" || highestSeverity === "high";
  return {
    ...review,
    verdict: blocking ? "fail" : review.verdict,
    highestSeverity,
  };
}

/**
 * Read the review in a finished run. It never passes without one: a run that
 * stopped on a limit fails with no findings, and an answer that is no review
 * fails with a critical one.
 */
export function reviewOf(
  { output, capacityStop, error, reason }: RunResult,
): Review {
  const found = findReview(output);
  if (found) return consistent(found);
  if (capacityStop) {
    return {
      verdict: "fail",
      body:
        `The agent stopped on a usage limit, rate limit or overloaded API before finishing the review. Retry later.${
          error ? `\n\nAgent message: ${error}` : ""
        }`,
      findings: [],
      highestSeverity: "none",
    };
  }
  return {
    verdict: "fail",
    body: output || error || reason || "Agent produced no output",
    findings: [{
      severity: "critical",
      file: "N/A",
      description: "Agent did not produce a structured result",
    }],
    highestSeverity: "critical",
  };
}
