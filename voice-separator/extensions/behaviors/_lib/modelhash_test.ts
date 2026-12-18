// SPDX-License-Identifier: MIT
import { assertEquals, assertRejects } from "jsr:@std/assert@1.0.14";
import { createHash } from "node:crypto";
import { SeparatorError } from "./errors.ts";
import { hashModel, manifestText, pinModel } from "./modelhash.ts";

const sha = (text: string) => createHash("sha256").update(text).digest("hex");

async function modelDir(): Promise<string> {
  const dir = await Deno.makeTempDir({ prefix: "voice-separator-model-" });
  await Deno.mkdir(`${dir}/b.mlmodelc/weights`, { recursive: true });
  await Deno.writeTextFile(`${dir}/z.txt`, "zed");
  await Deno.writeTextFile(`${dir}/a.txt`, "alpha");
  await Deno.writeTextFile(`${dir}/b.mlmodelc/weights/weight.bin`, "weights");
  return dir;
}

Deno.test("the pin is the hash of a sorted manifest of file hashes", async () => {
  const dir = await modelDir();
  try {
    const files = await hashModel(dir);
    assertEquals(files.map((f) => f.path), [
      "a.txt",
      "b.mlmodelc/weights/weight.bin",
      "z.txt",
    ]);
    const manifest = manifestText(files);
    assertEquals(
      manifest,
      `${sha("alpha")}  a.txt\n${
        sha("weights")
      }  b.mlmodelc/weights/weight.bin\n${sha("zed")}  z.txt\n`,
    );
    assertEquals(await pinModel(dir), sha(manifest));
  } finally {
    await Deno.remove(dir, { recursive: true });
  }
});

Deno.test("the pin changes with a file's content, name, or presence", async () => {
  const dir = await modelDir();
  try {
    const before = await pinModel(dir);
    await Deno.writeTextFile(`${dir}/z.txt`, "ZED");
    const changed = await pinModel(dir);
    await Deno.rename(`${dir}/z.txt`, `${dir}/y.txt`);
    const renamed = await pinModel(dir);
    await Deno.remove(`${dir}/y.txt`);
    const removed = await pinModel(dir);
    assertEquals(new Set([before, changed, renamed, removed]).size, 4);
  } finally {
    await Deno.remove(dir, { recursive: true });
  }
});

Deno.test("hidden files and folders are not part of the pin", async () => {
  const dir = await modelDir();
  try {
    const before = await pinModel(dir);
    await Deno.writeTextFile(`${dir}/.DS_Store`, "noise");
    await Deno.mkdir(`${dir}/.cache/huggingface`, { recursive: true });
    await Deno.writeTextFile(`${dir}/.cache/huggingface/lock`, "x");
    assertEquals(await pinModel(dir), before);
  } finally {
    await Deno.remove(dir, { recursive: true });
  }
});

Deno.test("a single model file can be pinned, and a missing or empty one cannot", async () => {
  const dir = await modelDir();
  try {
    assertEquals(
      (await hashModel(`${dir}/a.txt`)).map((f) => f.path),
      ["a.txt"],
    );
    await assertRejects(
      () => pinModel(`${dir}/missing`),
      SeparatorError,
      "Cannot read the model",
    );
    const empty = await Deno.makeTempDir();
    try {
      await assertRejects(() => pinModel(empty), SeparatorError, "no files");
    } finally {
      await Deno.remove(empty);
    }
  } finally {
    await Deno.remove(dir, { recursive: true });
  }
});

Deno.test("a symlink to a directory is refused, a symlink to a file is followed", async () => {
  const dir = await modelDir();
  const outside = await Deno.makeTempDir();
  try {
    await Deno.writeTextFile(`${outside}/f.bin`, "linked");
    await Deno.symlink(`${outside}/f.bin`, `${dir}/link.bin`);
    assertEquals(
      (await hashModel(dir)).some((f) => f.path === "link.bin"),
      true,
    );
    await Deno.remove(`${dir}/link.bin`);
    await Deno.symlink(outside, `${dir}/linkdir`);
    await assertRejects(() => hashModel(dir), SeparatorError, "symlink");
  } finally {
    await Deno.remove(dir, { recursive: true });
    await Deno.remove(outside, { recursive: true });
  }
});
