// SPDX-License-Identifier: MIT
/**
 * What each engine needs on its command line and how its output reads. Every
 * engine is run on one WAV, offline, and gives back segments of speech with a
 * voice label. Raw output can hold voice embeddings, which are never kept: the
 * parsers read only times and labels. @module
 */
import { z } from "npm:zod@4.6.7";
import { SeparatorTransportError } from "./errors.ts";
import { SHERPA_RUNNER } from "./sherpa_runner.ts";
import type {
  EngineName,
  Segment,
  SeparatorGlobalArgs,
  VoiceTotal,
} from "./schemas.ts";

/** Speech by one engine-labelled voice, in milliseconds on the WAV's clock. */
export interface RawSegment {
  start_ms: number;
  end_ms: number;
  label: string;
}

/** Where an engine delivers its answer. */
export type OutputMode = "stdout" | "file";

/** What one engine needs to run and be read. */
export interface EngineSpec {
  output: OutputMode;
  /** The command line, given the WAV and (for file output) the file to write. */
  command(
    args: SeparatorGlobalArgs,
    wavPath: string,
    outputPath: string,
  ): string[];
  /** Read the answer from the process's stdout or the output file. */
  parse(text: string): RawSegment[];
}

/** Put `defaults` before `extra`, leaving out any default flag `extra` already sets. */
function withDefaults(defaults: string[], extra: string[]): string[] {
  const flags = new Set(extra.filter((item) => item.startsWith("--")));
  const kept: string[] = [];
  for (let i = 0; i < defaults.length; i++) {
    const isFlag = defaults[i].startsWith("--");
    const takesValue = isFlag && i + 1 < defaults.length &&
      !defaults[i + 1].startsWith("--");
    if (isFlag && flags.has(defaults[i])) {
      if (takesValue) i++;
      continue;
    }
    kept.push(defaults[i]);
  }
  return [...kept, ...extra];
}

/** RTTM lines: `SPEAKER <file> 1 <start s> <duration s> <NA> <NA> <label> <NA> <NA>`. */
export function parseRttm(text: string): RawSegment[] {
  const segments: RawSegment[] = [];
  for (const line of text.split("\n")) {
    const fields = line.trim().split(/\s+/);
    if (fields[0] !== "SPEAKER" || fields.length < 8) continue;
    const start = Number(fields[3]);
    const duration = Number(fields[4]);
    if (!Number.isFinite(start) || !Number.isFinite(duration)) {
      throw new SeparatorTransportError(
        `Unreadable RTTM line: ${line.slice(0, 80)}`,
      );
    }
    segments.push({
      start_ms: Math.round(start * 1000),
      end_ms: Math.round((start + duration) * 1000),
      label: fields[7],
    });
  }
  return segments;
}

/** Parse an engine's JSON output and check it against the shape this extension reads. */
function readJson<S extends z.ZodType>(
  what: string,
  schema: S,
  text: string,
): z.output<S> {
  let value;
  try {
    value = JSON.parse(text);
  } catch (cause) {
    throw new SeparatorTransportError(`${what} did not give JSON.`, { cause });
  }
  const parsed = schema.safeParse(value);
  if (parsed.success) return parsed.data;
  throw new SeparatorTransportError(
    `${what} gave an unexpected result: ${parsed.error.message}`,
  );
}

const FluidOffline = z.object({
  segments: z.array(
    z.object({
      speakerId: z.string(),
      startTimeSeconds: z.number(),
      endTimeSeconds: z.number(),
    }).loose(),
  ),
}).loose();

/** FluidAudio's offline JSON; its per-segment embeddings are ignored. */
export function parseFluidOffline(text: string): RawSegment[] {
  const { segments } = readJson("fluidaudio", FluidOffline, text);
  return segments.map((s) => ({
    start_ms: Math.round(s.startTimeSeconds * 1000),
    end_ms: Math.round(s.endTimeSeconds * 1000),
    label: s.speakerId,
  }));
}

const Sortformer = z.object({
  segments: z.array(
    z.object({
      speaker: z.string(),
      startTimeSeconds: z.number(),
      endTimeSeconds: z.number(),
    }).loose(),
  ),
}).loose();

/** FluidAudio's Sortformer JSON. */
export function parseSortformer(text: string): RawSegment[] {
  const { segments } = readJson("fluidaudio sortformer", Sortformer, text);
  return segments.map((s) => ({
    start_ms: Math.round(s.startTimeSeconds * 1000),
    end_ms: Math.round(s.endTimeSeconds * 1000),
    label: s.speaker,
  }));
}

const SherpaSegments = z.array(z.object({
  start_ms: z.number(),
  end_ms: z.number(),
  voice: z.string(),
}));

/** The JSON the sherpa-onnx runner script prints. */
export function parseSherpa(text: string): RawSegment[] {
  return readJson("the sherpa-onnx runner", SherpaSegments, text).map((s) => ({
    start_ms: s.start_ms,
    end_ms: s.end_ms,
    label: s.voice,
  }));
}

/** The engines, by name. */
export const ENGINES = {
  speakrs: {
    output: "stdout",
    command: (a, wav, _output) => [
      a.binary,
      "diarize",
      ...withDefaults(
        ["--mode", "coreml", "--model-dir", a.modelDir],
        a.extraArgs,
      ),
      wav,
    ],
    parse: parseRttm,
  },
  fluidaudio: {
    output: "file",
    command: (a, wav, out) => [
      a.binary,
      "process",
      wav,
      "--mode",
      "offline",
      "--output",
      out,
      ...(a.clusteringThreshold === undefined
        ? []
        : ["--threshold", String(a.clusteringThreshold)]),
      "--max-speakers",
      String(a.maxVoices),
      ...a.extraArgs,
    ],
    parse: parseFluidOffline,
  },
  "fluidaudio-sortformer": {
    output: "file",
    command: (a, wav, out) => [
      a.binary,
      "sortformer",
      wav,
      "--offline",
      "--output",
      out,
      ...a.extraArgs,
    ],
    parse: parseSortformer,
  },
  "sherpa-onnx": {
    output: "stdout",
    command: (a, wav, _output) => [
      a.binary,
      "-I",
      "-c",
      SHERPA_RUNNER,
      a.modelDir,
      wav,
      "0",
      String(a.clusteringThreshold ?? 1.0),
      ...a.extraArgs,
    ],
    parse: parseSherpa,
  },
  speakerkit: {
    output: "file",
    command: (a, wav, out) => [
      a.binary,
      "diarize",
      "--audio-path",
      wav,
      "--model-path",
      a.modelDir,
      "--rttm-path",
      out,
      ...(a.clusteringThreshold === undefined
        ? []
        : ["--cluster-distance-threshold", String(a.clusteringThreshold)]),
      ...a.extraArgs,
    ],
    parse: parseRttm,
  },
} satisfies Record<EngineName, EngineSpec>;

/** Segments and per-voice totals, from an engine's raw segments. */
export interface Normalized {
  segments: Segment[];
  voices: VoiceTotal[];
}

/**
 * Clamp segments to the audio, drop empty ones, order them, and name the
 * voices `voice-1`, `voice-2`, ... by first speech, so records do not depend on
 * an engine's labels.
 */
export function normalizeSegments(
  raw: RawSegment[],
  durationMs: number,
): Normalized {
  const clamped = raw
    .map((s) => ({
      start_ms: Math.max(0, s.start_ms),
      end_ms: Math.min(durationMs, s.end_ms),
      label: s.label,
    }))
    .filter((s) => s.end_ms > s.start_ms)
    .sort((a, b) => a.start_ms - b.start_ms || a.end_ms - b.end_ms);
  const names = new Map<string, string>();
  const totals = new Map<string, VoiceTotal>();
  const segments = clamped.map((s) => {
    let voice = names.get(s.label);
    if (!voice) {
      voice = `voice-${names.size + 1}`;
      names.set(s.label, voice);
      totals.set(voice, { voice, speech_ms: 0, segments: 0 });
    }
    const total = totals.get(voice)!;
    total.speech_ms += s.end_ms - s.start_ms;
    total.segments += 1;
    return { start_ms: s.start_ms, end_ms: s.end_ms, voice };
  });
  return { segments, voices: [...totals.values()] };
}
