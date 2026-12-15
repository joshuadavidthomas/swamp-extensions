// SPDX-License-Identifier: MIT
/** Encodes recordings for T3 Code's transcription route. @module */
import { T3CodeError } from "./errors.ts";

type Bytes = Uint8Array<ArrayBuffer>;

/** Recordings `encodeRecording` accepts; both hold 16 kHz mono 16-bit samples. */
export type RecordingType = "audio/wav" | "audio/pcm";

/** Recognition choices sent with a recording. */
export interface SpeechOptions {
  language: string;
  translateToEnglish: boolean;
}

/** Marks 16-bit samples; without it the server reads 32-bit floats. */
const PCM16_FLAG = 0x8000_0000;

const viewOf = (bytes: Bytes): DataView =>
  new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);

const tagAt = (bytes: Bytes, offset: number): string =>
  String.fromCharCode(...bytes.subarray(offset, offset + 4));

/** Find the chunks of a WAV file by name. */
function wavChunks(bytes: Bytes): Map<string, Bytes> {
  const chunks = new Map<string, Bytes>();
  const view = viewOf(bytes);
  let offset = 12;
  while (offset + 8 <= bytes.byteLength) {
    const size = view.getUint32(offset + 4, true);
    const start = offset + 8;
    // subarray stops at the end, as a streamed file can overstate its size.
    chunks.set(tagAt(bytes, offset), bytes.subarray(start, start + size));
    offset = start + size + size % 2;
  }
  return chunks;
}

/** Whether a format chunk describes 16 kHz mono 16-bit PCM. */
function isSpeechFormat(format: Bytes | undefined): boolean {
  if (!format || format.byteLength < 16) return false;
  const view = viewOf(format);
  return view.getUint16(0, true) === 1 && view.getUint16(2, true) === 1 &&
    view.getUint32(4, true) === 16_000 && view.getUint16(14, true) === 16;
}

function wavSamples(bytes: Bytes): Bytes {
  const isWav = tagAt(bytes, 0) === "RIFF" && tagAt(bytes, 8) === "WAVE";
  const chunks = isWav ? wavChunks(bytes) : new Map<string, Bytes>();
  const data = chunks.get("data");
  if (data && isSpeechFormat(chunks.get("fmt "))) return data;
  throw new T3CodeError(
    "The recording must be a 16 kHz mono 16-bit PCM WAV file. Convert it with: ffmpeg -i in.m4a -ar 16000 -ac 1 -c:a pcm_s16le out.wav",
  );
}

/**
 * Frame a recording as T3 Code reads it: a little-endian length, JSON options
 * of that length, then raw samples.
 */
export function encodeRecording(
  audio: string,
  type: RecordingType,
  { language, translateToEnglish }: SpeechOptions,
): Bytes {
  const bytes = Uint8Array.from(atob(audio), (char) => char.charCodeAt(0));
  const samples = type === "audio/wav" ? wavSamples(bytes) : bytes;
  if (samples.byteLength === 0 || samples.byteLength % 2 !== 0) {
    throw new T3CodeError("The recording has no complete 16-bit samples.");
  }
  const options = new TextEncoder().encode(JSON.stringify({
    speechLanguage: language,
    speechTranslateToEnglish: translateToEnglish,
    speechCustomWords: [],
    speechRemoveFillerWords: true,
    speechSilenceFiltering: true,
  }));
  const body = new Uint8Array(4 + options.byteLength + samples.byteLength);
  viewOf(body).setUint32(0, options.byteLength + PCM16_FLAG, true);
  body.set(options, 4);
  body.set(samples, 4 + options.byteLength);
  return body;
}
