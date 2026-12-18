// SPDX-License-Identifier: MIT
/**
 * Separate the voices in one WAV with a local speaker-diarization engine, read
 * in place and run with the network denied. The definition owns the engine and
 * its pinned model; a call gives only the WAV. Records hold segments and
 * measurements, never audio or voice embeddings.
 *
 * @module
 */
import { z } from "npm:zod@4.6.7";
import { rejectUnknownArguments } from "./_lib/arguments.ts";
import {
  type BehaviorContext,
  MAX_OUTPUT_BYTES,
  type MethodResult,
  now,
} from "./_lib/behavior.ts";
import { ENGINES, normalizeSegments } from "./_lib/engines.ts";
import { EngineCommandError, SeparatorError } from "./_lib/errors.ts";
import { loadedModels, policyViolations } from "./_lib/lms.ts";
import { pinModel } from "./_lib/modelhash.ts";
import { readTimeOutput, runProcess, sandboxed } from "./_lib/process.ts";
import { expandHome } from "./_lib/paths.ts";
import { SplitRecord } from "./_lib/schemas.ts";
import type { SeparatorGlobalArgs } from "./_lib/schemas.ts";
import { inspectWav } from "./_lib/wav.ts";

/** What a pre-flight check is given. */
export interface CheckContext {
  globalArgs: SeparatorGlobalArgs;
  unresolvedMethodArgs?: unknown;
}

/** The only call argument a check reads. */
const CheckedArgs = z.object({
  wavPath: z.string().min(1).optional(),
}).loose();

/** Local voice separation: a WAV in, voice segments out. */
export const behavior = {
  type: "@josh/voice-separator/separator",
  version: "2026.12.18.1",
  globalArguments: z.object({
    engine: z.enum([
      "speakrs",
      "fluidaudio",
      "fluidaudio-sortformer",
      "sherpa-onnx",
      "speakerkit",
    ]).describe(
      "The separation engine this definition runs.",
    ),
    binary: z.string().min(1).describe(
      "Path to the engine's command: speakrs, fluidaudiocli, argmax-cli, or for sherpa-onnx a Python interpreter with sherpa-onnx, numpy and soundfile installed.",
    ),
    environment: z.record(z.string(), z.string()).default({}).describe(
      "Environment variables for the engine, such as CFFIXED_USER_HOME for FluidAudio's model folder.",
    ),
    extraArgs: z.array(z.string()).default([]).describe(
      "Extra command-line arguments for the engine, after the ones this extension sets.",
    ),
    modelDir: z.string().min(1).describe(
      "The directory (or file) holding the engine's model files; it is hashed and compared with modelSha256 before every run.",
    ),
    modelSha256: z.string().regex(/^[0-9a-f]{64}$/).describe(
      "The pin for modelDir: the SHA-256 of its manifest of file hashes (see the README).",
    ),
    maxVoices: z.number().int().min(1).max(64).default(8).describe(
      "Most voices a split may have; an engine that finds more fails the run. FluidAudio is also told to stop at this many.",
    ),
    clusteringThreshold: z.number().positive().optional().describe(
      "The engine's clustering distance threshold, for FluidAudio, sherpa-onnx (default 1.0) and SpeakerKit.",
    ),
    timeoutMs: z.number().int().min(1_000).max(2_147_483_647).default(1_800_000)
      .describe("Limit for one engine run."),
    llmPolicy: z.enum(["idle", "unloaded"]).default("idle").describe(
      "idle: LM Studio models may be loaded but must not be generating or queued. unloaded: no model may be loaded.",
    ),
    lmsBinary: z.string().min(1).default("~/.lmstudio/bin/lms").describe(
      "Path to LM Studio's lms command.",
    ),
  }),
  resources: {
    split: {
      description:
        "The voice segments one engine found in one WAV, with the engine, model hash, wall time, peak memory, and the WAV's path, sample count and duration",
      schema: SplitRecord,
      lifetime: "infinite",
      garbageCollection: 5,
    },
  },
  checks: {
    "local-llm-idle": {
      description:
        "Refuse to run while LM Studio has a model generating or queued (llmPolicy idle) or loaded at all (llmPolicy unloaded)",
      labels: ["policy", "live"],
      appliesTo: ["separate"],
      execute: async (
        { globalArgs }: CheckContext,
      ): Promise<{ pass: boolean; errors?: string[] }> => {
        try {
          const models = await loadedModels(expandHome(globalArgs.lmsBinary));
          const errors = policyViolations(globalArgs.llmPolicy, models);
          return errors.length ? { pass: false, errors } : { pass: true };
        } catch (error) {
          return {
            pass: false,
            errors: [
              `Could not read LM Studio's state, so it cannot be shown idle: ${
                error instanceof Error ? error.message : String(error)
              }`,
            ],
          };
        }
      },
    },
    "model-pinned": {
      description:
        "The files under modelDir hash to modelSha256, so the engine runs the model the definition pinned",
      labels: ["policy"],
      appliesTo: ["separate"],
      execute: async (
        { globalArgs }: CheckContext,
      ): Promise<{ pass: boolean; errors?: string[] }> => {
        try {
          const actual = await pinModel(expandHome(globalArgs.modelDir));
          return actual === globalArgs.modelSha256 ? { pass: true } : {
            pass: false,
            errors: [
              `The model at ${globalArgs.modelDir} hashes to ${actual}, not the pinned ${globalArgs.modelSha256}.`,
            ],
          };
        } catch (error) {
          return {
            pass: false,
            errors: [error instanceof Error ? error.message : String(error)],
          };
        }
      },
    },
    "audio-present": {
      description:
        "The WAV exists and its header says 16 kHz, mono, 32-bit float",
      labels: ["policy"],
      appliesTo: ["separate"],
      execute: async (
        { unresolvedMethodArgs }: CheckContext,
      ): Promise<{ pass: boolean; errors?: string[] }> => {
        const parsed = CheckedArgs.safeParse(unresolvedMethodArgs ?? {});
        if (!parsed.success) {
          return { pass: false, errors: ["wavPath must be a file path."] };
        }
        // `swamp behavior validate` runs the checks without a call's
        // arguments; a real call without a wavPath fails its argument schema.
        const { wavPath } = parsed.data;
        if (wavPath === undefined) return { pass: true };
        // The method checks again once Swamp has resolved the expression.
        if (wavPath.includes("${{")) return { pass: true };
        try {
          await inspectWav(expandHome(wavPath));
          return { pass: true };
        } catch (error) {
          return {
            pass: false,
            errors: [error instanceof Error ? error.message : String(error)],
          };
        }
      },
    },
  },
  methods: {
    separate: {
      description:
        "Run the engine over one WAV, read in place with the network denied, and record its voice segments as split-<key>",
      kind: "action",
      arguments: z.object({
        wavPath: z.string().min(1).describe(
          "Absolute path of the WAV: 16 kHz, mono, 32-bit float. It is read where it is and never copied.",
        ),
        key: z.string().regex(/^[A-Za-z0-9][A-Za-z0-9._-]*$/).max(128).describe(
          "Names the record, split-<key>; such as the meeting id.",
        ),
        firstArrivalUs: z.number().int().nonnegative().optional().describe(
          "The stream's first_arrival_us from the recording's manifest, kept in the record for lining segments up with a transcript.",
        ),
      }),
      execute: async (
        args: { wavPath: string; key: string; firstArrivalUs?: number },
        ctx: BehaviorContext,
      ): Promise<MethodResult> => {
        const g = ctx.globalArgs;
        const wavPath = expandHome(args.wavPath);
        const audio = await inspectWav(wavPath, args.firstArrivalUs ?? null);
        ctx.logger.info("Voice separator: running an engine", {
          engine: g.engine,
        });
        const run = ctx.processRunner ?? runProcess;
        const engine = ENGINES[g.engine];
        const resolved: SeparatorGlobalArgs = {
          ...g,
          binary: expandHome(g.binary),
          modelDir: expandHome(g.modelDir),
        };
        // The output file of an engine that cannot print its answer; it may
        // hold voice embeddings, so it is removed as soon as it is read.
        const scratch = engine.output === "file"
          ? await Deno.makeTempDir({ prefix: "voice-separator-" })
          : null;
        const outputPath = scratch ? `${scratch}/out` : "";
        try {
          const started = Date.now();
          const result = await run({
            command: sandboxed(engine.command(resolved, wavPath, outputPath)),
            env: g.environment,
            timeoutMs: g.timeoutMs,
            maxOutputBytes: MAX_OUTPUT_BYTES,
            signal: ctx.signal,
          });
          const wallMs = Date.now() - started;
          const measured = readTimeOutput(result.stderr);
          if (result.code !== 0) {
            throw new EngineCommandError(
              g.engine,
              result.code,
              measured.stderr.trim().slice(-2_000) ||
                "The engine gave no detail.",
            );
          }
          const text = scratch
            ? await Deno.readTextFile(outputPath).catch(() => {
              throw new SeparatorError(
                `${g.engine} exited cleanly but wrote no output file.`,
              );
            })
            : result.stdout;
          const { segments, voices } = normalizeSegments(
            engine.parse(text),
            audio.durationMs,
          );
          if (voices.length > g.maxVoices) {
            throw new SeparatorError(
              `${g.engine} found ${voices.length} voices, over the limit of ${g.maxVoices}; the split is not usable.`,
            );
          }
          const handle = await ctx.writeResource(
            "split",
            `split-${args.key}`,
            {
              key: args.key,
              engine: g.engine,
              modelSha256: g.modelSha256,
              voiceCount: voices.length,
              voices,
              segments,
              wallMs,
              peakMemoryBytes: measured.peakMemoryBytes,
              maxResidentBytes: measured.maxResidentBytes,
              audio,
              networkDenied: true,
              llmPolicy: g.llmPolicy,
              updatedAt: now(),
            },
          );
          return { dataHandles: [handle] };
        } finally {
          if (scratch) {
            await Deno.remove(scratch, { recursive: true }).catch(() => {});
          }
        }
      },
    },
  },
};
rejectUnknownArguments(behavior);
