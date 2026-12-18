// SPDX-License-Identifier: MIT
/** Shared Zod shapes and types for the voice separator. @module */
import { z } from "npm:zod@4.6.7";

/** Any JSON object. */
export const JsonObject = z.record(z.string(), z.unknown());
/** Parsed JSON object. */
export type JsonRecord = z.output<typeof JsonObject>;

/** The engines this extension can run. */
export const ENGINE_NAMES = [
  "speakrs",
  "fluidaudio",
  "fluidaudio-sortformer",
  "sherpa-onnx",
  "speakerkit",
] as const;
/** One engine name. */
export type EngineName = typeof ENGINE_NAMES[number];

/** How LM Studio must look before an engine may run. */
export type LlmPolicy = "idle" | "unloaded";

/** Settings of one voice separator instance. */
export interface SeparatorGlobalArgs {
  engine: EngineName;
  binary: string;
  environment: Record<string, string>;
  extraArgs: string[];
  modelDir: string;
  modelSha256: string;
  maxVoices: number;
  clusteringThreshold?: number;
  timeoutMs: number;
  llmPolicy: LlmPolicy;
  lmsBinary: string;
}

const Milliseconds = z.number().int().nonnegative();

/** One stretch of speech by one voice, on the WAV's own clock. */
export const Segment = z.object({
  start_ms: Milliseconds,
  end_ms: Milliseconds,
  voice: z.string().min(1),
});
/** Parsed segment. */
export type Segment = z.output<typeof Segment>;

/** How long one voice spoke in the whole recording. */
export const VoiceTotal = z.object({
  voice: z.string().min(1),
  speech_ms: Milliseconds,
  segments: z.number().int().positive(),
});
/** Parsed voice total. */
export type VoiceTotal = z.output<typeof VoiceTotal>;

/** What was read from the WAV's header; the audio itself is never stored. */
export const AudioInfo = z.object({
  path: z.string().min(1),
  sampleRate: z.number().int().positive(),
  channels: z.number().int().positive(),
  bitsPerSample: z.number().int().positive(),
  sampleCount: z.number().int().nonnegative(),
  durationMs: Milliseconds,
  firstArrivalUs: z.number().int().nonnegative().nullable(),
});
/** Parsed audio facts. */
export type AudioInfo = z.output<typeof AudioInfo>;

/** The record `separate` writes as `split-<key>`. */
export const SplitRecord = z.object({
  key: z.string().min(1),
  engine: z.enum(ENGINE_NAMES),
  modelSha256: z.string().length(64),
  voiceCount: z.number().int().nonnegative(),
  voices: z.array(VoiceTotal),
  segments: z.array(Segment),
  wallMs: Milliseconds,
  peakMemoryBytes: z.number().int().nonnegative().nullable(),
  maxResidentBytes: z.number().int().nonnegative().nullable(),
  audio: AudioInfo,
  networkDenied: z.literal(true),
  llmPolicy: z.enum(["idle", "unloaded"]),
  updatedAt: z.string(),
});
/** Parsed split record. */
export type SplitRecord = z.output<typeof SplitRecord>;
