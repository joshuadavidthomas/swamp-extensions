import {
  assertEquals,
  assertRejects,
  assertStringIncludes,
} from "jsr:@std/assert@1.0.15";
import { behavior } from "./record.ts";
import type { Context } from "./_lib/runtime.ts";

const JPG = [0xff, 0xd8, 0xff];
const bytes = (...rest: number[]) => new Uint8Array([...JPG, ...rest]);

/** A record that remembers what was written to it. */
function fake(
  downloads: Record<string, Uint8Array> = {},
  people = ["ann-example"],
) {
  const stored = new Map<string, Record<string, unknown>>();
  const files = new Map<string, Uint8Array>();
  const context = {
    readResource: (name: string) => Promise.resolve(stored.get(name) ?? null),
    writeResource: (_: string, name: string, data: Record<string, unknown>) => {
      stored.set(name, data);
      return Promise.resolve({ name });
    },
    definition: { name: "will" },
    readModelData: () => Promise.resolve([]),
    createFileWriter: (_: string, name: string) => ({
      writeAll: (content: Uint8Array) => {
        files.set(name, content);
        return Promise.resolve({ name });
      },
    }),
    queryData: (q: string) =>
      Promise.resolve(
        people.filter((p) => q.includes(`"${p}"`))
          .map((modelName) => ({ modelName, specName: "profile" })),
      ),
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
  const cite = (args: Record<string, unknown>) =>
    behavior.methods.cite.execute(
      behavior.methods.cite.arguments.parse(args),
      context,
    );
  return { attach, cite, mayBeAbout, stored, files };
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

Deno.test("a record can't be said to be about somebody who isn't on file", async () => {
  const { mayBeAbout, stored } = fake();
  stored.set("citation", { title: "A will", form: "image" });
  await assertRejects(
    () => mayBeAbout({ people: ["ann-example", "ann-exmaple"], by: "me" }),
    Error,
    "Nobody on file is called ann-exmaple.",
  );
  assertEquals(stored.has("may-be-about"), false);
  // The desk files a download that somebody waited for, whoever it names.
  await mayBeAbout({ people: ["ann-exmaple"], by: "me", evenIfUnknown: true });
  assertEquals(stored.get("may-be-about")!.people, ["ann-exmaple"]);
  assertEquals("evenIfUnknown" in stored.get("may-be-about")!, false);
});

Deno.test("a citation keeps its words, and says what the document is", async () => {
  const { cite, stored } = fake();
  const said = { title: "Ann Example dies", form: "image" };
  await cite({
    ...said,
    date: "by 2 October 1952",
    place: "Exampleville, Example County, Ohio",
    category: "obituary",
    tags: ["article", "photo", "poem"],
    summary: "Names her parents and three brothers.",
  });
  const { date, place, category, tags } = stored.get("citation") as Record<
    string,
    Record<string, unknown>
  >;
  assertEquals([date.raw, date.kind, date.sort], [
    "by 2 October 1952",
    "before",
    "1952-10-02",
  ]);
  assertEquals([place.county, place.state], ["Example County", "Ohio"]);
  assertEquals([category, tags], ["obituary", ["article", "photo", "poem"]]);

  const problem = (over: Record<string, unknown>) =>
    behavior.methods.cite.arguments.safeParse({ ...said, ...over }).error
      ?.issues[0].message ?? "";
  // The error gives a way to write it, and a way to keep words that aren't one.
  assertStringIncludes(problem({ date: "1913 or 1915" }), "about 1820");
  assertStringIncludes(
    problem({ date: "1913 or 1915" }),
    `{"raw":"1913 or 1915","kind":"phrase"}`,
  );
  assertStringIncludes(problem({ date: "31 June 1901" }), "31 June 1901");
  assertStringIncludes(problem({ place: "Ohio; Iowa" }), "isn't one place");
  assertEquals(problem({ category: "newspaper" }) !== "", true);
  assertEquals(problem({ summary: "x".repeat(301) }) !== "", true);
  assertEquals(problem({ date: { raw: "1913 or 1915", kind: "phrase" } }), "");
  assertEquals(problem({ date: "", place: "" }), "");
});
