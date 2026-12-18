// SPDX-License-Identifier: MIT
import { assertEquals, assertThrows } from "jsr:@std/assert@1.0.14";
import {
  ENGINES,
  normalizeSegments,
  parseFluidOffline,
  parseRttm,
  parseSherpa,
  parseSortformer,
} from "./engines.ts";
import { SeparatorTransportError } from "./errors.ts";
import { SHERPA_RUNNER } from "./sherpa_runner.ts";
import { globals } from "./test_support.ts";

Deno.test("parseRttm reads speakrs and SpeakerKit lines and skips the rest", () => {
  const text = [
    "SPEAKER system 1 1.161594 1.333125 <NA> <NA> SPEAKER_00 <NA> <NA>",
    "",
    "something else",
    "SPEAKER system 1 8.5 0.4 <NA> <NA> SPEAKER_01 <NA> <NA>",
  ].join("\n");
  assertEquals(parseRttm(text), [
    { start_ms: 1162, end_ms: 2495, label: "SPEAKER_00" },
    { start_ms: 8500, end_ms: 8900, label: "SPEAKER_01" },
  ]);
  assertThrows(
    () => parseRttm("SPEAKER f 1 x y <NA> <NA> A <NA> <NA>"),
    SeparatorTransportError,
    "Unreadable RTTM",
  );
});

Deno.test("the FluidAudio parsers read times and labels and ignore embeddings", () => {
  assertEquals(
    parseFluidOffline(JSON.stringify({
      segments: [{
        speakerId: "S1",
        startTimeSeconds: 94.0238,
        endTimeSeconds: 95.9253,
        embedding: [0.1, 0.2],
        qualityScore: 1,
      }],
    })),
    [{ start_ms: 94024, end_ms: 95925, label: "S1" }],
  );
  assertEquals(
    parseSortformer(JSON.stringify({
      segments: [{
        speaker: "Speaker 0",
        speakerIndex: 0,
        startTimeSeconds: 90.16,
        endTimeSeconds: 90.48,
      }],
    })),
    [{ start_ms: 90160, end_ms: 90480, label: "Speaker 0" }],
  );
  assertThrows(() => parseFluidOffline("{}"), SeparatorTransportError);
  assertThrows(() => parseSortformer("nope"), SeparatorTransportError);
});

Deno.test("parseSherpa reads the runner script's JSON", () => {
  assertEquals(
    parseSherpa('[{"start_ms":10,"end_ms":20,"voice":"speaker_00"}]'),
    [{ start_ms: 10, end_ms: 20, label: "speaker_00" }],
  );
  assertThrows(() => parseSherpa('[{"start":1}]'), SeparatorTransportError);
});

Deno.test("normalizeSegments orders, clamps, drops empties, and names voices by first speech", () => {
  const { segments, voices } = normalizeSegments([
    { start_ms: 5_000, end_ms: 6_000, label: "B" },
    { start_ms: 1_000, end_ms: 2_000, label: "A" },
    { start_ms: 3_000, end_ms: 3_000, label: "C" },
    { start_ms: 9_500, end_ms: 12_000, label: "A" },
    { start_ms: 11_000, end_ms: 12_000, label: "D" },
    { start_ms: -50, end_ms: 400, label: "B" },
  ], 10_000);
  assertEquals(segments, [
    { start_ms: 0, end_ms: 400, voice: "voice-1" },
    { start_ms: 1_000, end_ms: 2_000, voice: "voice-2" },
    { start_ms: 5_000, end_ms: 6_000, voice: "voice-1" },
    { start_ms: 9_500, end_ms: 10_000, voice: "voice-2" },
  ]);
  assertEquals(voices, [
    { voice: "voice-1", speech_ms: 1_400, segments: 2 },
    { voice: "voice-2", speech_ms: 1_500, segments: 2 },
  ]);
  assertEquals(normalizeSegments([], 1_000), { segments: [], voices: [] });
});

Deno.test("each engine builds its command line", () => {
  const wav = "/audio/system.wav";
  assertEquals(
    ENGINES.speakrs.command(globals(), wav, ""),
    [
      "/engines/speakrs",
      "diarize",
      "--mode",
      "coreml",
      "--model-dir",
      "/engines/models",
      wav,
    ],
  );
  assertEquals(
    ENGINES.speakrs.command(globals({ extraArgs: ["--mode", "cpu"] }), wav, ""),
    [
      "/engines/speakrs",
      "diarize",
      "--model-dir",
      "/engines/models",
      "--mode",
      "cpu",
      wav,
    ],
  );
  assertEquals(
    ENGINES.fluidaudio.command(
      globals({ engine: "fluidaudio", binary: "/f", clusteringThreshold: 0.7 }),
      wav,
      "/tmp/out",
    ),
    [
      "/f",
      "process",
      wav,
      "--mode",
      "offline",
      "--output",
      "/tmp/out",
      "--threshold",
      "0.7",
      "--max-speakers",
      "8",
    ],
  );
  assertEquals(
    ENGINES["fluidaudio-sortformer"].command(
      globals({ binary: "/f" }),
      wav,
      "/tmp/out",
    ),
    ["/f", "sortformer", wav, "--offline", "--output", "/tmp/out"],
  );
  assertEquals(
    ENGINES["sherpa-onnx"].command(
      globals({ binary: "/py", modelDir: "/m" }),
      wav,
      "",
    ),
    ["/py", "-I", "-c", SHERPA_RUNNER, "/m", wav, "0", "1"],
  );
  assertEquals(
    ENGINES.speakerkit.command(
      globals({ binary: "/ak", modelDir: "/m" }),
      wav,
      "/tmp/out",
    ),
    [
      "/ak",
      "diarize",
      "--audio-path",
      wav,
      "--model-path",
      "/m",
      "--rttm-path",
      "/tmp/out",
    ],
  );
});

Deno.test("the sherpa-onnx runner has no way to keep audio or embeddings", () => {
  assertEquals(SHERPA_RUNNER.includes("open("), false);
  assertEquals(SHERPA_RUNNER.includes("write"), false);
  assertEquals(SHERPA_RUNNER.includes("embedding.onnx"), true);
});
