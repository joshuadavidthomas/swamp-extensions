import { assertEquals, assertRejects } from "jsr:@std/assert@1.0.15";
import { behavior } from "./record.ts";
import type { Context } from "./_lib/runtime.ts";

const JPG = [0xff, 0xd8, 0xff];
const bytes = (...rest: number[]) => new Uint8Array([...JPG, ...rest]);

/** A record that remembers what was written to it. */
function fake(downloads: Record<string, Uint8Array> = {}) {
  const stored = new Map<string, Record<string, unknown>>();
  const files = new Map<string, Uint8Array>();
  const context = {
    readResource: (name: string) => Promise.resolve(stored.get(name) ?? null),
    writeResource: (_: string, name: string, data: Record<string, unknown>) => {
      stored.set(name, data);
      return Promise.resolve({ name });
    },
    createFileWriter: (_: string, name: string) => ({
      writeAll: (content: Uint8Array) => {
        files.set(name, content);
        return Promise.resolve({ name });
      },
    }),
    dataRepository: {
      getContent: (type: string, _: string, name: string) =>
        Promise.resolve(downloads[`${type} ${name}`] ?? null),
    },
  } as unknown as Context;
  const attach = (args: Record<string, unknown>) =>
    behavior.methods.attach.execute(
      behavior.methods.attach.arguments.parse(args),
      context,
    );
  const mayBeAbout = (args: Record<string, unknown>) =>
    behavior.methods.may_be_about.execute(
      behavior.methods.may_be_about.arguments.parse(args),
      context,
    );
  return { attach, mayBeAbout, stored, files };
}

Deno.test("a working copy never replaces the scan it came from", async () => {
  const dir = await Deno.makeTempDir();
  await Deno.mkdir(`${dir}/cropped`);
  await Deno.writeFile(`${dir}/page.jpg`, bytes(1));
  await Deno.writeFile(`${dir}/cropped/page.jpg`, bytes(2));
  await Deno.writeTextFile(`${dir}/error.jpg`, "<!DOCTYPE HTML>");
  const { attach, stored, files } = fake();
  await attach({ path: `${dir}/page.jpg` });
  await attach({ path: `${dir}/cropped/page.jpg`, workingCopy: "cropped" });
  assertEquals(files.get("scan-page.jpg"), bytes(1));
  assertEquals(files.get("working-scan-page.jpg"), bytes(2));
  assertEquals([...stored.keys()], ["info-page.jpg", "working-page.jpg"]);
  // Nor does another scan that happens to share its name.
  await assertRejects(
    () => attach({ path: `${dir}/cropped/page.jpg` }),
    Error,
    "already stored",
  );
  await assertRejects(
    () => attach({ path: `${dir}/error.jpg` }),
    Error,
    "not a picture",
  );
});

Deno.test("a download is filed from Swamp's copy, not the Downloads folder", async () => {
  const { attach, files, stored } = fake({
    "@josh/genealogy/fold3 scan-12-3": bytes(7),
  });
  await attach({ download: { site: "fold3", id: "12/3" } });
  assertEquals(files.get("scan-fold3-12-3.jpg"), bytes(7));
  assertEquals(stored.get("info-fold3-12-3.jpg")?.addedFrom, "fold3 12/3");
  await assertRejects(
    () => attach({ download: { site: "fold3", id: "9" } }),
    Error,
    "no saved file",
  );
});

Deno.test("who a record may be about is kept beside the citation, with who said so", async () => {
  const { mayBeAbout, stored } = fake();
  const said = { people: ["ann-example", "ann-example"], by: "me" };
  await assertRejects(() => mayBeAbout(said), Error, "Cite the record");
  const citation = { title: "A will", form: "image" };
  stored.set("citation", citation);
  await mayBeAbout(said);
  const { at, ...rest } = stored.get("may-be-about")!;
  assertEquals(rest, { people: ["ann-example"], by: "me" });
  assertEquals(typeof at, "string");
  assertEquals(stored.get("citation"), citation);
  // A later answer stands instead, even that it is nobody.
  await mayBeAbout({ people: [], by: "me" });
  assertEquals(stored.get("may-be-about")!.people, []);
  assertEquals(
    behavior.methods.may_be_about.arguments
      .safeParse({ people: ["Ann Example"], by: "me" }).success,
    false,
  );
});
