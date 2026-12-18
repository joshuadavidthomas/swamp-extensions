// SPDX-License-Identifier: MIT
/** Test doubles shared by the voice separator tests. @module */
import { createModelTestContext } from "jsr:@swamp-club/swamp-testing@0.20261211.92";
import type { BehaviorContext } from "./behavior.ts";
import type {
  ProcessRequest,
  ProcessResult,
  ProcessRunner,
} from "./process.ts";
import type { SeparatorGlobalArgs } from "./schemas.ts";

/** A 16 kHz mono float WAV: a 44-byte header and `samples` zero samples. */
export function wavBytes(
  samples: number,
  format: {
    formatTag?: number;
    channels?: number;
    sampleRate?: number;
    bits?: number;
    dataSize?: number;
  } = {},
): Uint8Array {
  const { formatTag = 3, channels = 1, sampleRate = 16_000, bits = 32 } =
    format;
  const dataBytes = samples * (bits / 8);
  const bytes = new Uint8Array(44 + dataBytes);
  const view = new DataView(bytes.buffer);
  const text = (at: number, value: string) =>
    [...value].forEach((c, i) => bytes[at + i] = c.charCodeAt(0));
  text(0, "RIFF");
  view.setUint32(4, 36 + dataBytes, true);
  text(8, "WAVE");
  text(12, "fmt ");
  view.setUint32(16, 16, true);
  view.setUint16(20, formatTag, true);
  view.setUint16(22, channels, true);
  view.setUint32(24, sampleRate, true);
  view.setUint32(28, sampleRate * channels * (bits / 8), true);
  view.setUint16(32, channels * (bits / 8), true);
  view.setUint16(34, bits, true);
  text(36, "data");
  view.setUint32(40, format.dataSize ?? dataBytes, true);
  return bytes;
}

/** Write a WAV into a fresh temp directory; the caller removes `dir`. */
export async function tempWav(
  samples: number,
  format?: Parameters<typeof wavBytes>[1],
): Promise<{ dir: string; path: string }> {
  const dir = await Deno.makeTempDir({ prefix: "voice-separator-test-" });
  const path = `${dir}/system.wav`;
  await Deno.writeFile(path, wavBytes(samples, format));
  return { dir, path };
}

/** The `/usr/bin/time -l` block a real run prints to stderr. */
export const TIME_BLOCK = [
  "        2.32 real         0.68 user         0.73 sys",
  "           618987520  maximum resident set size",
  "                   0  average shared memory size",
  "               16215  page reclaims",
  "          8937653976  peak memory footprint",
].join("\n");

/** Default settings for a speakrs-backed definition. */
export function globals(
  overrides: Partial<SeparatorGlobalArgs> = {},
): SeparatorGlobalArgs {
  return {
    engine: "speakrs",
    binary: "/engines/speakrs",
    environment: {},
    extraArgs: [],
    modelDir: "/engines/models",
    modelSha256: "a".repeat(64),
    maxVoices: 8,
    timeoutMs: 1_800_000,
    llmPolicy: "idle",
    lmsBinary: "/lms",
    ...overrides,
  };
}

/** Build a method context around a process runner. */
export function setup(
  run: (request: ProcessRequest) => ProcessResult | Promise<ProcessResult>,
  overrides: Partial<SeparatorGlobalArgs> = {},
) {
  const globalArgs = globals(overrides);
  const { context, getWrittenResources } = createModelTestContext({
    globalArgs,
  });
  const requests: ProcessRequest[] = [];
  const processRunner: ProcessRunner = async (request) => {
    requests.push(request);
    return await run(request);
  };
  const ctx: BehaviorContext = { ...context, globalArgs, processRunner };
  return {
    ctx,
    requests,
    written: () =>
      getWrittenResources().map(({ specName, name, data }) => ({
        specName,
        name,
        data,
      })),
  };
}
