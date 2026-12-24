import { assertEquals, assertRejects } from "jsr:@std/assert@1.0.15";
import type { Context } from "./_lib/runtime.ts";
import { behavior } from "./person.ts";

Deno.test("a correction noted again keeps what the owner said about it", async () => {
  const saved = new Map<string, Record<string, unknown>>();
  const context = {
    readResource: (name: string) => Promise.resolve(saved.get(name) ?? null),
    writeResource: (
      _spec: string,
      name: string,
      data: Record<string, unknown>,
    ) => {
      saved.set(name, data);
      return Promise.resolve({});
    },
  } as unknown as Context;
  const { note_correction, mark_correction } = behavior.methods;
  const mistake = {
    site: "Example Graves",
    url: `https://graves.example/${"long-".repeat(30)}1`,
    about: "First name",
    says: "Anne",
    shouldSay: "Ann",
    because: "Her own signature",
    by: "x",
  };
  await note_correction.execute(mistake, context);
  const [name] = [...saved.keys()];
  assertEquals(saved.get(name)?.status, "open");

  await mark_correction.execute(
    { correction: name, status: "reported" },
    context,
  );
  await note_correction.execute(
    { ...mistake, because: "Her signature and her stone" },
    context,
  );
  assertEquals(saved.size, 1);
  assertEquals(saved.get(name)?.status, "reported");
  assertEquals(saved.get(name)?.because, "Her signature and her stone");

  // Another mistake on that page, and the same one on another page.
  await note_correction.execute({ ...mistake, about: "Death date" }, context);
  await note_correction.execute(
    { ...mistake, url: `${mistake.url}2` },
    context,
  );
  assertEquals(saved.size, 3);
  await assertRejects(() =>
    mark_correction.execute({ correction: "profile", status: "fixed" }, context)
  );
});
