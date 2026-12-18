// SPDX-License-Identifier: MIT
import { assertEquals, assertRejects } from "jsr:@std/assert@1.0.14";
import { AudioError } from "./errors.ts";
import { tempWav, wavBytes } from "./test_support.ts";
import { formatProblems, inspectWav, parseWavHeader } from "./wav.ts";

Deno.test("parseWavHeader reads Hex's 44-byte header", () => {
  const bytes = wavBytes(16_000);
  assertEquals(parseWavHeader(bytes, bytes.length), {
    formatTag: 3,
    channels: 1,
    sampleRate: 16_000,
    bitsPerSample: 32,
    dataBytes: 64_000,
  });
});

Deno.test("parseWavHeader sizes an unfinished data chunk from the file", () => {
  for (const dataSize of [0, 0xffffffff]) {
    const bytes = wavBytes(100, { dataSize });
    assertEquals(parseWavHeader(bytes, bytes.length).dataBytes, 400);
  }
});

Deno.test("parseWavHeader skips chunks it does not need", () => {
  const plain = wavBytes(10);
  const list = new Uint8Array(8 + 5 + 1);
  new DataView(list.buffer).setUint32(4, 5, true);
  list.set([..."LIST"].map((c) => c.charCodeAt(0)));
  const bytes = new Uint8Array([
    ...plain.subarray(0, 36),
    ...list,
    ...plain.subarray(36),
  ]);
  assertEquals(parseWavHeader(bytes, bytes.length).dataBytes, 40);
});

Deno.test("parseWavHeader refuses what is not a WAV", () => {
  const notWav = new TextEncoder().encode("not a wav file at all");
  try {
    parseWavHeader(notWav, notWav.length);
    throw new Error("expected an AudioError");
  } catch (error) {
    assertEquals(error instanceof AudioError, true);
  }
});

Deno.test("formatProblems names every way the format is wrong", () => {
  assertEquals(
    formatProblems({
      formatTag: 1,
      channels: 2,
      sampleRate: 44_100,
      bitsPerSample: 16,
      dataBytes: 0,
    }).length,
    4,
  );
  assertEquals(
    formatProblems({
      formatTag: 3,
      channels: 1,
      sampleRate: 16_000,
      bitsPerSample: 32,
      dataBytes: 4,
    }),
    [],
  );
});

Deno.test("inspectWav reports the facts the record keeps", async () => {
  const { dir, path } = await tempWav(48_000);
  try {
    assertEquals(await inspectWav(path, 5_000), {
      path,
      sampleRate: 16_000,
      channels: 1,
      bitsPerSample: 32,
      sampleCount: 48_000,
      durationMs: 3_000,
      firstArrivalUs: 5_000,
    });
  } finally {
    await Deno.remove(dir, { recursive: true });
  }
});

Deno.test("inspectWav refuses a missing file, a wrong format, and an empty recording", async () => {
  await assertRejects(
    () => inspectWav("/nonexistent/system.wav"),
    AudioError,
    "Cannot read the WAV",
  );
  const stereo = await tempWav(10, { channels: 2 });
  const pcm16 = await tempWav(10, { formatTag: 1, bits: 16 });
  const empty = await tempWav(0);
  try {
    await assertRejects(
      () => inspectWav(stereo.path),
      AudioError,
      "2 channels",
    );
    await assertRejects(
      () => inspectWav(pcm16.path),
      AudioError,
      "not 32-bit float",
    );
    await assertRejects(() => inspectWav(empty.path), AudioError, "no audio");
  } finally {
    for (const { dir } of [stereo, pcm16, empty]) {
      await Deno.remove(dir, { recursive: true });
    }
  }
});
