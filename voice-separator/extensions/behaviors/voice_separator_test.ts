// SPDX-License-Identifier: MIT
import { assertEquals, assertRejects } from "jsr:@std/assert@1.0.14";
import { createHash } from "node:crypto";
import { EngineCommandError, SeparatorError } from "./_lib/errors.ts";
import { pinModel } from "./_lib/modelhash.ts";
import type { ProcessRequest } from "./_lib/process.ts";
import { globals, setup, tempWav, TIME_BLOCK } from "./_lib/test_support.ts";
import { behavior } from "./voice_separator.ts";

const { methods, checks, resources } = behavior;

const RTTM = [
  "SPEAKER system 1 1.000 2.000 <NA> <NA> SPEAKER_01 <NA> <NA>",
  "SPEAKER system 1 4.000 1.000 <NA> <NA> SPEAKER_00 <NA> <NA>",
  "SPEAKER system 1 6.000 3.000 <NA> <NA> SPEAKER_01 <NA> <NA>",
].join("\n");

const okRun = (stdout: string) => (_: ProcessRequest) => ({
  code: 0,
  stdout,
  stderr: `engine log\n${TIME_BLOCK}\n`,
});

/** Run a test with a 10 second WAV on disk, then remove it. */
async function withWav(
  test: (path: string) => Promise<void>,
  samples = 160_000,
): Promise<void> {
  const { dir, path } = await tempWav(samples);
  try {
    await test(path);
  } finally {
    await Deno.remove(dir, { recursive: true });
  }
}

Deno.test("separate runs the engine sandboxed over the WAV in place and records the split", async () => {
  await withWav(async (wav) => {
    const { ctx, requests, written } = setup(okRun(RTTM), {
      environment: { CFFIXED_USER_HOME: "/engine-home" },
    });
    const result = await methods.separate.execute(
      { wavPath: wav, key: "m-1", firstArrivalUs: 1_234 },
      ctx,
    );
    assertEquals(result.dataHandles.length, 1);
    assertEquals(requests.length, 1);
    assertEquals(requests[0].command.slice(0, 6), [
      "/usr/bin/sandbox-exec",
      "-p",
      "(version 1)(allow default)(deny network*)",
      "/usr/bin/time",
      "-l",
      "/engines/speakrs",
    ]);
    assertEquals(requests[0].command.at(-1), wav);
    assertEquals(requests[0].env, { CFFIXED_USER_HOME: "/engine-home" });
    const [record] = written();
    assertEquals(record.specName, "split");
    assertEquals(record.name, "split-m-1");
    const data = record.data;
    assertEquals(data.engine, "speakrs");
    assertEquals(data.modelSha256, "a".repeat(64));
    assertEquals(data.voiceCount, 2);
    assertEquals(data.voices, [
      { voice: "voice-1", speech_ms: 5_000, segments: 2 },
      { voice: "voice-2", speech_ms: 1_000, segments: 1 },
    ]);
    assertEquals(data.segments, [
      { start_ms: 1_000, end_ms: 3_000, voice: "voice-1" },
      { start_ms: 4_000, end_ms: 5_000, voice: "voice-2" },
      { start_ms: 6_000, end_ms: 9_000, voice: "voice-1" },
    ]);
    assertEquals(data.peakMemoryBytes, 8_937_653_976);
    assertEquals(data.maxResidentBytes, 618_987_520);
    assertEquals(data.networkDenied, true);
    assertEquals(data.audio, {
      path: wav,
      sampleRate: 16_000,
      channels: 1,
      bitsPerSample: 32,
      sampleCount: 160_000,
      durationMs: 10_000,
      firstArrivalUs: 1_234,
    });
    assertEquals(
      resources.split.schema.safeParse(data).success,
      true,
    );
    // Only times and counts are stored: no audio, no embeddings.
    assertEquals(JSON.stringify(data).includes("embedding"), false);
  });
});

Deno.test("an engine that writes a file is read from a temporary folder that is removed", async () => {
  await withWav(async (wav) => {
    let outputPath = "";
    const { ctx, written } = setup((request) => {
      outputPath = request.command[request.command.indexOf("--output") + 1];
      Deno.writeTextFileSync(
        outputPath,
        JSON.stringify({
          segments: [{
            speakerId: "S1",
            startTimeSeconds: 1,
            endTimeSeconds: 2.5,
            embedding: [0.25, 0.5],
          }],
        }),
      );
      return { code: 0, stdout: "", stderr: TIME_BLOCK };
    }, { engine: "fluidaudio", binary: "/engines/fluidaudiocli" });
    await methods.separate.execute({ wavPath: wav, key: "m-2" }, ctx);
    assertEquals(written()[0].data.segments, [
      { start_ms: 1_000, end_ms: 2_500, voice: "voice-1" },
    ]);
    assertEquals(JSON.stringify(written()[0].data).includes("0.25"), false);
    assertEquals(outputPath.startsWith("/"), true);
    let gone = false;
    try {
      Deno.statSync(outputPath);
    } catch {
      gone = true;
    }
    assertEquals(gone, true);
  });
});

Deno.test("a failing engine fails the run with its exit code and message, and records nothing", async () => {
  await withWav(async (wav) => {
    const { ctx, written } = setup(() => ({
      code: 2,
      stdout: "",
      stderr: `model failed to load\n${TIME_BLOCK}`,
    }));
    const error = await assertRejects(
      () => methods.separate.execute({ wavPath: wav, key: "m-3" }, ctx),
      EngineCommandError,
      "speakrs failed (exit 2)",
    );
    assertEquals(error.message.includes("model failed to load"), true);
    assertEquals(error.message.includes("peak memory"), false);
    assertEquals(written(), []);
  });
});

Deno.test("a split with more voices than maxVoices is refused", async () => {
  await withWav(async (wav) => {
    const { ctx, written } = setup(okRun(RTTM), { maxVoices: 1 });
    await assertRejects(
      () => methods.separate.execute({ wavPath: wav, key: "m-4" }, ctx),
      SeparatorError,
      "found 2 voices, over the limit of 1",
    );
    assertEquals(written(), []);
  });
});

Deno.test("an engine that exits cleanly without its output file is an error", async () => {
  await withWav(async (wav) => {
    const { ctx } = setup(
      () => ({ code: 0, stdout: "", stderr: TIME_BLOCK }),
      { engine: "speakerkit", binary: "/engines/argmax-cli" },
    );
    await assertRejects(
      () => methods.separate.execute({ wavPath: wav, key: "m-5" }, ctx),
      SeparatorError,
      "wrote no output file",
    );
  });
});

Deno.test("silence is a valid split with no voices; memory is null when not measured", async () => {
  await withWav(async (wav) => {
    const { ctx, written } = setup(() => ({ code: 0, stdout: "", stderr: "" }));
    await methods.separate.execute({ wavPath: wav, key: "quiet" }, ctx);
    const data = written()[0].data;
    assertEquals(data.voiceCount, 0);
    assertEquals(data.segments, []);
    assertEquals(data.peakMemoryBytes, null);
  });
});

Deno.test("a WAV in the wrong format never reaches the engine", async () => {
  const { dir, path } = await tempWav(100, { channels: 2 });
  try {
    const { ctx, requests } = setup(okRun(RTTM));
    await assertRejects(
      () => methods.separate.execute({ wavPath: path, key: "m-6" }, ctx),
      SeparatorError,
      "16 kHz mono 32-bit float",
    );
    assertEquals(requests, []);
  } finally {
    await Deno.remove(dir, { recursive: true });
  }
});

Deno.test("separate takes the cancellation signal and the definition's time limit", async () => {
  await withWav(async (wav) => {
    const { ctx, requests } = setup(okRun(RTTM), { timeoutMs: 5_000 });
    await methods.separate.execute({ wavPath: wav, key: "m-7" }, ctx);
    assertEquals(requests[0].timeoutMs, 5_000);
    assertEquals(requests[0].signal, ctx.signal);
  });
});

// Pre-flight checks.

/** A fake `lms` that prints `json` for `ps --json`. */
async function fakeLms(
  json: string,
  exit = 0,
): Promise<{ dir: string; path: string }> {
  const dir = await Deno.makeTempDir({ prefix: "voice-separator-lms-" });
  const path = `${dir}/lms`;
  await Deno.writeTextFile(
    path,
    `#!/bin/sh\n[ "$1 $2" = "ps --json" ] || exit 9\ncat <<'JSON'\n${json}\nJSON\nexit ${exit}\n`,
  );
  await Deno.chmod(path, 0o755);
  return { dir, path };
}

async function lmsVerdict(
  json: string,
  policy: "idle" | "unloaded" = "idle",
): Promise<{ pass: boolean; errors?: string[] }> {
  const { dir, path } = await fakeLms(json);
  try {
    return await checks["local-llm-idle"].execute({
      globalArgs: globals({ lmsBinary: path, llmPolicy: policy }),
    });
  } finally {
    await Deno.remove(dir, { recursive: true });
  }
}

Deno.test("local-llm-idle passes with nothing loaded or only idle models", async () => {
  assertEquals(await lmsVerdict("[]"), { pass: true });
  assertEquals(
    await lmsVerdict('[{"identifier":"gemma","status":"idle","queued":0}]'),
    { pass: true },
  );
});

Deno.test("local-llm-idle refuses a generating or queued model", async () => {
  const generating = await lmsVerdict(
    '[{"identifier":"gemma","status":"generating","queued":0}]',
  );
  assertEquals(generating.pass, false);
  assertEquals(generating.errors, ["gemma is generating; it must be idle."]);
  const queued = await lmsVerdict(
    '[{"identifier":"gemma","status":"idle","queued":3}]',
  );
  assertEquals(queued.pass, false);
  assertEquals(queued.errors, ["gemma has 3 queued request(s)."]);
});

Deno.test("local-llm-idle under the unloaded policy refuses any loaded model", async () => {
  const verdict = await lmsVerdict(
    '[{"identifier":"gemma","status":"idle","queued":0}]',
    "unloaded",
  );
  assertEquals(verdict.pass, false);
  assertEquals(await lmsVerdict("[]", "unloaded"), { pass: true });
});

Deno.test("local-llm-idle fails closed when lms cannot be read", async () => {
  const missing = await checks["local-llm-idle"].execute({
    globalArgs: globals({ lmsBinary: "/nonexistent/lms" }),
  });
  assertEquals(missing.pass, false);
  assertEquals(missing.errors?.[0].includes("cannot be shown idle"), true);
  const { dir, path } = await fakeLms("not json");
  try {
    const garbled = await checks["local-llm-idle"].execute({
      globalArgs: globals({ lmsBinary: path }),
    });
    assertEquals(garbled.pass, false);
  } finally {
    await Deno.remove(dir, { recursive: true });
  }
});

Deno.test("model-pinned passes when the files match the pin and fails when they change", async () => {
  const dir = await Deno.makeTempDir({ prefix: "voice-separator-pin-" });
  try {
    await Deno.writeTextFile(`${dir}/weights.bin`, "weights");
    const pin = await pinModel(dir);
    assertEquals(
      pin,
      createHash("sha256").update(
        `${
          createHash("sha256").update("weights").digest("hex")
        }  weights.bin\n`,
      ).digest("hex"),
    );
    const pinned = globals({ modelDir: dir, modelSha256: pin });
    assertEquals(await checks["model-pinned"].execute({ globalArgs: pinned }), {
      pass: true,
    });
    await Deno.writeTextFile(`${dir}/weights.bin`, "tampered");
    const verdict = await checks["model-pinned"].execute({
      globalArgs: pinned,
    });
    assertEquals(verdict.pass, false);
    assertEquals(verdict.errors?.[0].includes(pin), true);
    const missing = await checks["model-pinned"].execute({
      globalArgs: globals({ modelDir: `${dir}/gone` }),
    });
    assertEquals(missing.pass, false);
  } finally {
    await Deno.remove(dir, { recursive: true });
  }
});

Deno.test("audio-present checks the WAV the call names", async () => {
  const good = await tempWav(1_600);
  const bad = await tempWav(1_600, { sampleRate: 44_100 });
  try {
    const run = (unresolvedMethodArgs?: { wavPath?: string | number }) =>
      checks["audio-present"].execute({
        globalArgs: globals(),
        unresolvedMethodArgs,
      });
    assertEquals(await run({ wavPath: good.path }), { pass: true });
    const wrong = await run({ wavPath: bad.path });
    assertEquals(wrong.pass, false);
    assertEquals(wrong.errors?.[0].includes("44100"), true);
    assertEquals((await run({ wavPath: "/nonexistent.wav" })).pass, false);
    assertEquals((await run({ wavPath: "" })).pass, false);
    assertEquals((await run({ wavPath: 7 })).pass, false);
    // `swamp behavior validate` gives no call arguments; there is nothing to check.
    assertEquals(await run({}), { pass: true });
    assertEquals(await run(undefined), { pass: true });
    // An expression Swamp has not resolved yet is checked again by the method.
    assertEquals(
      await run({ wavPath: "${{ data.latest('hex','m').attributes.path }}" }),
      { pass: true },
    );
  } finally {
    await Deno.remove(good.dir, { recursive: true });
    await Deno.remove(bad.dir, { recursive: true });
  }
});

Deno.test("every check runs before separate only", () => {
  for (const name of Object.keys(checks) as (keyof typeof checks)[]) {
    assertEquals(checks[name].appliesTo, ["separate"]);
  }
  assertEquals(Object.keys(checks).sort(), [
    "audio-present",
    "local-llm-idle",
    "model-pinned",
  ]);
});
