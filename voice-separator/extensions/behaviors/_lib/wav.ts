// SPDX-License-Identifier: MIT
/** Reads a WAV file's header without reading its audio. @module */
import { AudioError } from "./errors.ts";
import type { AudioInfo } from "./schemas.ts";

const WAVE_FORMAT_IEEE_FLOAT = 3;
const WAVE_FORMAT_EXTENSIBLE = 0xfffe;
/** The only input every engine is tested with. */
export const EXPECTED = { sampleRate: 16_000, channels: 1, bitsPerSample: 32 };
const HEADER_BYTES = 4_096;

/** What a header says, before it is checked against the expected format. */
export interface WavHeader {
  formatTag: number;
  channels: number;
  sampleRate: number;
  bitsPerSample: number;
  dataBytes: number;
}

/** Parse the RIFF chunks in the start of a WAV file. `fileSize` bounds an unfinished data chunk. */
export function parseWavHeader(bytes: Uint8Array, fileSize: number): WavHeader {
  const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  const tag = (at: number) =>
    String.fromCharCode(...bytes.subarray(at, at + 4));
  if (bytes.length < 12 || tag(0) !== "RIFF" || tag(8) !== "WAVE") {
    throw new AudioError("The file is not a RIFF WAVE file.");
  }
  let format: Omit<WavHeader, "dataBytes"> | undefined;
  let at = 12;
  while (at + 8 <= bytes.length) {
    const id = tag(at);
    const size = view.getUint32(at + 4, true);
    const body = at + 8;
    if (id === "fmt " && body + 16 <= bytes.length) {
      let formatTag = view.getUint16(body, true);
      if (
        formatTag === WAVE_FORMAT_EXTENSIBLE && size >= 40 &&
        body + 26 <= bytes.length
      ) {
        formatTag = view.getUint16(body + 24, true);
      }
      format = {
        formatTag,
        channels: view.getUint16(body + 2, true),
        sampleRate: view.getUint32(body + 4, true),
        bitsPerSample: view.getUint16(body + 14, true),
      };
    } else if (id === "data") {
      if (!format) {
        throw new AudioError(
          "The WAV has a data chunk before its format chunk.",
        );
      }
      const remaining = Math.max(0, fileSize - body);
      // A recording that was never finalized has a size of 0 or 0xFFFFFFFF.
      const dataBytes = size === 0 || size === 0xffffffff || size > remaining
        ? remaining
        : size;
      return { ...format, dataBytes };
    }
    at = body + size + (size % 2);
  }
  throw new AudioError("The WAV header has no data chunk in its first 4 KiB.");
}

/** The problems with a header, as sentences; empty when the audio is usable. */
export function formatProblems(header: WavHeader): string[] {
  const problems: string[] = [];
  if (header.formatTag !== WAVE_FORMAT_IEEE_FLOAT) {
    problems.push(
      `its samples are not 32-bit float (format ${header.formatTag})`,
    );
  }
  if (header.bitsPerSample !== EXPECTED.bitsPerSample) {
    problems.push(`it has ${header.bitsPerSample} bits per sample, not 32`);
  }
  if (header.channels !== EXPECTED.channels) {
    problems.push(`it has ${header.channels} channels, not 1`);
  }
  if (header.sampleRate !== EXPECTED.sampleRate) {
    problems.push(`its sample rate is ${header.sampleRate} Hz, not 16000`);
  }
  return problems;
}

/** Read and check a WAV's header; throws an {@link AudioError} when it is missing or the wrong format. */
export async function inspectWav(
  path: string,
  firstArrivalUs: number | null = null,
): Promise<AudioInfo> {
  let file: Deno.FsFile;
  try {
    file = await Deno.open(path, { read: true });
  } catch (cause) {
    throw new AudioError(
      `Cannot read the WAV at ${path}: ${
        cause instanceof Error ? cause.message : cause
      }`,
    );
  }
  try {
    const { size, isFile } = await file.stat();
    if (!isFile) throw new AudioError(`${path} is not a file.`);
    const head = new Uint8Array(Math.min(HEADER_BYTES, size));
    let read = 0;
    while (read < head.length) {
      const n = await file.read(head.subarray(read));
      if (n === null) break;
      read += n;
    }
    const header = parseWavHeader(head.subarray(0, read), size);
    const problems = formatProblems(header);
    if (problems.length) {
      throw new AudioError(
        `${path} must be 16 kHz mono 32-bit float, but ${
          problems.join(" and ")
        }.`,
      );
    }
    const sampleCount = Math.floor(header.dataBytes / 4);
    if (sampleCount === 0) throw new AudioError(`${path} holds no audio.`);
    return {
      path,
      sampleRate: header.sampleRate,
      channels: header.channels,
      bitsPerSample: header.bitsPerSample,
      sampleCount,
      durationMs: Math.round((sampleCount / header.sampleRate) * 1000),
      firstArrivalUs,
    };
  } finally {
    file.close();
  }
}
