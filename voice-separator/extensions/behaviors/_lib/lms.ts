// SPDX-License-Identifier: MIT
/** Reads LM Studio's loaded models with `lms ps --json`. @module */
import { z } from "npm:zod@4.6.7";
import { type ProcessRunner, runProcess } from "./process.ts";
import { SeparatorTransportError } from "./errors.ts";
import type { LlmPolicy } from "./schemas.ts";

const LoadedModel = z.object({
  identifier: z.string().optional(),
  modelKey: z.string().optional(),
  status: z.string().optional(),
  queued: z.number().int().nonnegative().optional(),
}).loose();
const LmsPs = z.array(LoadedModel);
/** One loaded model as `lms ps --json` reports it. */
export type LoadedModel = z.output<typeof LoadedModel>;

/** List the models LM Studio has loaded. */
export async function loadedModels(
  lmsBinary: string,
  run: ProcessRunner = runProcess,
  timeoutMs = 30_000,
): Promise<LoadedModel[]> {
  const result = await run({
    command: [lmsBinary, "ps", "--json"],
    timeoutMs,
    maxOutputBytes: 4_194_304,
  });
  if (result.code !== 0) {
    throw new SeparatorTransportError(
      `${lmsBinary} ps --json failed (exit ${result.code}): ${
        result.stderr.trim().slice(-500) || "no detail"
      }`,
    );
  }
  let value: unknown;
  try {
    value = JSON.parse(result.stdout);
  } catch (cause) {
    throw new SeparatorTransportError(
      `${lmsBinary} ps --json did not print JSON.`,
      { cause },
    );
  }
  const parsed = LmsPs.safeParse(value);
  if (!parsed.success) {
    throw new SeparatorTransportError(
      `${lmsBinary} ps --json returned an unexpected result: ${parsed.error.message}`,
    );
  }
  return parsed.data;
}

/** Why the loaded models forbid a separation under `policy`; empty when it may run. */
export function policyViolations(
  policy: LlmPolicy,
  models: LoadedModel[],
): string[] {
  const name = (model: LoadedModel) =>
    model.identifier ?? model.modelKey ?? "an unnamed model";
  if (policy === "unloaded") {
    return models.map((model) =>
      `LM Studio has ${name(model)} loaded; llmPolicy is "unloaded".`
    );
  }
  return models.flatMap((model) => {
    const problems: string[] = [];
    if (model.status === undefined) {
      problems.push(`LM Studio does not report a status for ${name(model)}.`);
    } else if (model.status !== "idle") {
      problems.push(`${name(model)} is ${model.status}; it must be idle.`);
    }
    if ((model.queued ?? 0) > 0) {
      problems.push(`${name(model)} has ${model.queued} queued request(s).`);
    }
    return problems;
  });
}
