import { assertEquals } from "jsr:@std/assert@1.0.15";
import { DRIVERS } from "../../_shared/browse.ts";
import {
  type Asked,
  compare,
  type Past,
  pastSearches,
  soundex,
} from "../../_shared/history.ts";
import {
  arrivals,
  download,
  holdMinutes,
  nextAllowed,
  refusalIn,
  repeatedForbidden,
  silentRefusal,
  snapshotDownloads,
  withDownloadLock,
} from "../../_shared/site.ts";
import type { JsonRecord } from "../../_shared/runtime.ts";
import { scanType } from "../../_shared/scan.ts";
import { bytes, JPG, mockContext } from "../../_shared/test_http.ts";
import { behavior as searchHistory } from "./search_history.ts";

const past = (fields: Past["fields"], over: Partial<Past> = {}): Past => ({
  fields,
  status: "complete",
  total: 0,
  hits: [],
  at: "2026-12-01T00:00:00Z",
  by: "test",
  url: "",
  ...over,
});
const ask = (name: string, over: Partial<Asked> = {}): Asked => ({
  name,
  spellings: [],
  ...over,
});

Deno.test("soundex matches the published examples", () => {
  const codes = ["Robert", "Rupert", "Ashcraft", "Tymczak", "Pfister", "Lee"];
  assertEquals(codes.map(soundex), [
    "R163",
    "R163",
    "A261",
    "T522",
    "P236",
    "L000",
  ]);
});

Deno.test("a surname search covers the full name, and not the reverse", () => {
  assertEquals(compare(ask("Ann Smith"), past({ text: "Smith" })), {
    spelling: "same",
    gaps: [],
  });
  assertEquals(compare(ask("Smith"), past({ text: '"Ann Smith"' })), {
    spelling: "same",
    gaps: ['only with "ann"', "only that exact phrase"],
  });
  assertEquals(
    compare(ask("Ann Smith"), past({ text: "Smith Ann" }))?.gaps,
    [],
  );
});

Deno.test("finds spellings that sound alike, and says so", () => {
  assertEquals(compare(ask("Smith"), past({ text: "Smyth" })), {
    spelling: "similar",
    gaps: [],
  });
  assertEquals(
    compare(ask("Smith", { spellings: ["Smyth"] }), past({ text: "Smyth" }))
      ?.spelling,
    "same",
  );
  assertEquals(compare(ask("Smith"), past({ text: "Jones" })), null);
});

Deno.test("a narrower place or time is a gap, a different one is no match", () => {
  const asked = ask("Smith", {
    place: "Barren, Kentucky",
    from: 1800,
    to: 1850,
  });
  const gaps = (fields: Past["fields"]) =>
    compare(asked, past({ text: "Smith", ...fields }))?.gaps;
  assertEquals(gaps({}), []);
  assertEquals(gaps({ place: "kentucky", from: 1790, to: 1860 }), []);
  assertEquals(gaps({ from: 1820 }), ["only 1820 to the end"]);
  assertEquals(gaps({ place: "Missouri" }), undefined);
  assertEquals(gaps({ from: 1851 }), undefined);
});

Deno.test("an unfinished search never counts as an answer", () => {
  const gaps = (over: Partial<Past>) =>
    compare(ask("Smith"), past({ text: "Smith" }, over))?.gaps;
  assertEquals(gaps({ status: "partial", total: 900 }), ["saved 0 of 900"]);
  assertEquals(gaps({ status: "not_saved" }), ["results were not saved"]);
  assertEquals(gaps({ status: "blocked", reason: "r" }), ["blocked: r"]);
});

Deno.test("only a new or changed non-empty picture or PDF counts as a download", async () => {
  const dir = await Deno.makeTempDir();
  try {
    await Deno.writeTextFile(`${dir}/existing.jpg`, "old");
    const before = await snapshotDownloads(dir);
    await Deno.writeTextFile(`${dir}/note.txt`, "x");
    await Deno.writeTextFile(`${dir}/half.jpg.crdownload`, "x");
    await Deno.writeTextFile(`${dir}/empty.jpg`, "");
    assertEquals(await arrivals(dir, before), []);

    await Deno.writeTextFile(`${dir}/image (1).jpg`, "new-jpeg");
    assertEquals(await arrivals(dir, before), [`${dir}/image (1).jpg`]);

    // Modifying a pre-existing file's size is also detected.
    await Deno.writeTextFile(`${dir}/existing.jpg`, "old-but-longer");
    assertEquals(await arrivals(dir, before), [
      `${dir}/existing.jpg`,
      `${dir}/image (1).jpg`,
    ]);
  } finally {
    await Deno.remove(dir, { recursive: true });
  }
});

Deno.test("withDownloadLock serializes concurrent downloads and recovers stale locks", async () => {
  const dir = await Deno.makeTempDir();
  const controller = new AbortController();
  try {
    let active = 0;
    let peak = 0;
    const order: string[] = [];
    const run = (label: string) =>
      withDownloadLock(
        dir,
        controller.signal,
        async () => {
          active++;
          peak = Math.max(peak, active);
          order.push(`start:${label}`);
          await new Promise((done) => setTimeout(done, 25));
          order.push(`end:${label}`);
          active--;
          return label;
        },
        { pollMs: 5 },
      );
    const results = await Promise.all([run("a"), run("b")]);
    assertEquals(results, ["a", "b"]);
    assertEquals(peak, 1);
    assertEquals(order[1].replace("end:", ""), order[0].replace("start:", ""));

    // Simulate a stale lock by running a quick check with staleMs: 0 while a lock exists.
    let innerEntered = false;
    const staleHolder = withDownloadLock(
      dir,
      controller.signal,
      async () => {
        await new Promise((done) => setTimeout(done, 40));
      },
      { pollMs: 5, staleMs: 60_000 },
    );
    await new Promise((done) => setTimeout(done, 10));
    await withDownloadLock(
      dir,
      controller.signal,
      () => {
        innerEntered = true;
        return Promise.resolve();
      },
      { pollMs: 5, staleMs: 1 },
    );
    assertEquals(innerEntered, true);
    await staleHolder;
  } finally {
    await Deno.remove(dir, { recursive: true });
  }
});

Deno.test("download captures any newly arrived scan, removes the temp file, and preserves pre-existing files", async () => {
  const dir = await Deno.makeTempDir();
  const prevDriver = Deno.env.get("GENEALOGY_BROWSER_DRIVER");
  const keepPath = `${dir}/user-photo.jpg`;
  const arrivedPath = `${dir}/image (4).jpg`;
  const partialPath = `${dir}/image (4).jpg.crdownload`;
  const refusedPath = `${dir}/bad-page.jpg`;
  await Deno.writeFile(keepPath, bytes(JPG));
  Deno.env.set("GENEALOGY_BROWSER_DRIVER", "fake");
  let mode: "ok" | "refused" = "ok";
  DRIVERS.fake = {
    downloadsFolder: () => dir,
    isOffline: () => false,
    run: async (_script, _signal, beforeClosing) => {
      if (mode === "ok") {
        await Deno.writeTextFile(partialPath, "partial");
        setTimeout(async () => {
          await Deno.writeFile(arrivedPath, bytes(JPG));
          await Deno.remove(partialPath);
        }, 40);
      } else {
        await Deno.writeTextFile(refusedPath, "<html>not an image</html>");
      }
      await beforeClosing();
      return { loaded: true, title: "Example Page", text: "" };
    },
  };
  try {
    const savedResources: Array<
      { spec: string; name: string; status: unknown }
    > = [];
    const savedFiles: string[] = [];
    const ctx = mockContext({
      definition: { name: "familysearch" },
      writeResource: (spec, name, data) => {
        savedResources.push({ spec, name, status: data.status });
        return Promise.resolve({ name });
      },
      createFileWriter: (_spec, name) => ({
        writeAll: () => {
          savedFiles.push(name);
          return Promise.resolve({ name });
        },
        writeText: () => Promise.resolve({ name }),
      }),
    });

    await download(
      ctx,
      { id: "3:1:TEST-1", by: "tester" },
      "https://www.familysearch.org/ark:/61903/3:1:TEST-1",
      "// script",
    );
    assertEquals(savedFiles, ["scan-3-1-test-1"]);
    assertEquals(
      savedResources.find((r) => r.spec === "download")?.status,
      "saved",
    );
    // Pre-existing user file stays; captured temp download is cleaned up.
    assertEquals((await Deno.stat(keepPath)).isFile, true);
    let arrivedExists = true;
    try {
      await Deno.stat(arrivedPath);
    } catch (error) {
      if (error instanceof Deno.errors.NotFound) arrivedExists = false;
      else throw error;
    }
    assertEquals(arrivedExists, false);

    // A refused non-image file is NOT deleted.
    mode = "refused";
    await download(
      ctx,
      { id: "3:1:TEST-2", by: "tester" },
      "https://www.familysearch.org/ark:/61903/3:1:TEST-2",
      "// script",
    );
    assertEquals(
      savedResources.filter((r) => r.spec === "download").at(-1)?.status,
      "refused",
    );
    assertEquals((await Deno.stat(refusedPath)).isFile, true);
  } finally {
    delete DRIVERS.fake;
    if (prevDriver === undefined) Deno.env.delete("GENEALOGY_BROWSER_DRIVER");
    else Deno.env.set("GENEALOGY_BROWSER_DRIVER", prevDriver);
    await Deno.remove(dir, { recursive: true });
  }
});

Deno.test("a file is judged by its contents, not its name", () => {
  const type = (bytes: number[] | string) =>
    scanType(
      Array.isArray(bytes)
        ? new Uint8Array(bytes)
        : new TextEncoder().encode(bytes),
    )?.extension;
  for (const not of ["", "<html>", "<!DOCTYPE HTML>", '{"error":1}', "<?xml"]) {
    assertEquals(type(not), undefined, not);
  }
  assertEquals(type([0xff, 0xd8, 0xff, 0xe0]), "jpg");
  assertEquals(type([0x89, 0x50, 0x4e, 0x47]), "png");
  assertEquals(type("%PDF-1.4"), "pdf");
  assertEquals(type([0x49, 0x49, 0x2a, 0]), "tif");
  assertEquals(type([0, 0, 0, 0x0c, 0x6a, 0x50, 0x20, 0x20]), "jp2");
});

Deno.test("two different pages that never arrive look like a refusal, one doesn't", () => {
  const got = (id: string, day: number, reason?: string) => ({
    id,
    url: "",
    title: "",
    by: "",
    at: `2026-01-0${day}`,
    status: reason ? "refused" as const : "saved" as const,
    reason,
  });
  const none = "No file arrived";
  assertEquals(silentRefusal("a", []), false);
  assertEquals(silentRefusal("a", [got("a", 1, none)]), false);
  assertEquals(silentRefusal("b", [got("a", 1, none)]), true);
  assertEquals(silentRefusal("c", [got("a", 1, none), got("b", 2)]), false);

  const forbidden =
    "The site refused with 403 from deepzoomcloud.familysearch.org/dz/v1/apid/$dist";
  assertEquals(repeatedForbidden("a", []), false);
  assertEquals(repeatedForbidden("a", [got("a", 1, forbidden)]), false);
  assertEquals(repeatedForbidden("b", [got("a", 1, forbidden)]), true);
  assertEquals(
    repeatedForbidden("c", [got("a", 1, forbidden), got("b", 2)]),
    false,
  );
});

Deno.test("single-image 403 and locked films do not trip site-wide hold-download while 401, 429, and repeated 403 do", async () => {
  const dir = await Deno.makeTempDir();
  const prevDriver = Deno.env.get("GENEALOGY_BROWSER_DRIVER");
  Deno.env.set("GENEALOGY_BROWSER_DRIVER", "fake");
  type FakeBrowseResult = {
    loaded: boolean;
    title: string;
    text: string;
    answers?: Array<{ status: number | null; from: string; type: string }>;
    locked?: string | null;
  };
  let nextResult: FakeBrowseResult = {
    loaded: true,
    title: "Restricted Film",
    text: "",
  };
  DRIVERS.fake = {
    downloadsFolder: () => dir,
    isOffline: () => false,
    run: () => Promise.resolve(nextResult),
  };
  try {
    const downloads: Array<{ name: string; attributes: JsonRecord }> = [];
    const written: Array<{ spec: string; name: string; data: JsonRecord }> = [];
    const ctx = mockContext({
      definition: { name: "familysearch" },
      readModelData: (_owner, spec) =>
        Promise.resolve(
          spec === "download"
            ? downloads.map((d) => ({
              modelType: "@josh/genealogy/archives/familysearch",
              modelName: "familysearch",
              specName: "download",
              name: d.name,
              attributes: d.attributes,
            }))
            : [],
        ),
      writeResource: (spec, name, data) => {
        written.push({ spec, name, data });
        if (spec === "download") downloads.push({ name, attributes: data });
        return Promise.resolve({ name });
      },
    });
    const runOne = async (id: string) => {
      written.length = 0;
      await download(
        ctx,
        { id, by: "tester" },
        `https://www.familysearch.org/ark:/61903/${id}`,
        "// script",
        { gap: 5 },
      );
      return [...written];
    };

    // 1. Disabled/contract-restricted film: locked refusal, NO hold, NO rest.
    nextResult = {
      loaded: true,
      title: "Contract Film",
      text: "",
      answers: [],
      locked: "Due to contract restrictions this feature is disabled",
    };
    const lockedRes = await runOne("3:1:LOCKED-1");
    assertEquals(lockedRes.some((r) => r.spec === "hold"), false);
    assertEquals(lockedRes.some((r) => r.spec === "rest"), false);
    assertEquals(
      lockedRes.find((r) => r.spec === "download")?.data.reason,
      "This page can't be downloaded here: Due to contract restrictions this feature is disabled",
    );

    // 2. Single-image 403 from deepzoomcloud: per-image refusal, NO site-wide hold.
    const dist403 = {
      status: 403,
      from:
        "deepzoomcloud.familysearch.org/service/records/storage/deepzoomcloud/dz/v1/apid:TH-909/$dist",
      type: "",
    };
    nextResult = {
      loaded: true,
      title: "Affiliate Film 1",
      text: "",
      answers: [dist403],
    };
    const first403 = await runOne("3:1:AFFIL-1");
    assertEquals(first403.some((r) => r.spec === "hold"), false);
    assertEquals(
      String(first403.find((r) => r.spec === "download")?.data.reason)
        .startsWith("The site refused with 403 from "),
      true,
    );

    // 3. Second consecutive DIFFERENT image returning 403: triggers inferred hold (told: false).
    nextResult = {
      loaded: true,
      title: "Affiliate Film 2",
      text: "",
      answers: [dist403],
    };
    const second403 = await runOne("3:1:AFFIL-2");
    const hold403 = second403.find((r) => r.spec === "hold");
    assertEquals(Boolean(hold403), true);
    assertEquals(hold403?.data.told, false);

    // 4. 429 and 401 still trigger immediate site-wide holds (told: true) on the very first try.
    downloads.length = 0;
    nextResult = {
      loaded: true,
      title: "Rate Limited",
      text: "",
      answers: [{ status: 429, from: "familysearch.org/download", type: "" }],
    };
    const res429 = await runOne("3:1:LIMIT-1");
    assertEquals(res429.find((r) => r.spec === "hold")?.data.told, true);

    downloads.length = 0;
    nextResult = {
      loaded: true,
      title: "Signed Out",
      text: "",
      answers: [{ status: 401, from: "familysearch.org/download", type: "" }],
    };
    const res401 = await runOne("3:1:AUTH-1");
    assertEquals(res401.find((r) => r.spec === "hold")?.data.told, true);
  } finally {
    delete DRIVERS.fake;
    if (prevDriver === undefined) Deno.env.delete("GENEALOGY_BROWSER_DRIVER");
    else Deno.env.set("GENEALOGY_BROWSER_DRIVER", prevDriver);
    await Deno.remove(dir, { recursive: true });
  }
});

Deno.test("a missing file is explained by what the site answered", () => {
  const got = (status: number | null) => ({
    status,
    from: "www.example.org/image",
    type: "",
  });
  assertEquals(refusalIn([]), null);
  assertEquals(refusalIn([got(200), got(null), got(404)]), null);
  assertEquals(
    refusalIn([got(200), got(403)]),
    "The site refused with 403 from www.example.org/image",
  );
  // A sign-in fixes this one, however long we wait.
  assertEquals(
    refusalIn([got(403), got(401)]),
    "The site wants a new sign-in: 401 from www.example.org/image",
  );
});

Deno.test("a pause starts at 5 minutes and doubles while the site says no", () => {
  const hold = (minutes: number) => ({
    until: "2026-12-01T12:00:00Z",
    minutes,
    reason: "r",
    told: true,
    at: "2026-12-01T11:45:00Z",
  });
  const soon = new Date("2026-12-01T12:01:00Z");
  assertEquals(holdMinutes(null, soon), 5);
  assertEquals(holdMinutes(hold(5), soon), 10);
  assertEquals(holdMinutes(hold(240), soon), 240);
  assertEquals(holdMinutes(hold(0), soon), 5);
  assertEquals(holdMinutes(hold(240), new Date("2026-12-02T12:00:00Z")), 5);
  assertEquals(holdMinutes(hold(40), soon, "2026-12-01T11:30:00Z"), 80);
  assertEquals(holdMinutes(hold(40), soon, "2026-12-01T12:00:30Z"), 5);
});

Deno.test("a site with an hourly limit is left alone until the hour frees a place", () => {
  const at = new Date("2026-12-01T12:00:00Z");
  const tries = ["11:50", "10:30", "11:20", "11:40"]
    .map((t) => `2026-12-01T${t}:00.000Z`);
  assertEquals(nextAllowed(tries, 3, at), "2026-12-01T12:20:00.000Z");
  assertEquals(nextAllowed(tries, 4, at), null);
  assertEquals(nextAllowed(tries, 5, at), null);
});

Deno.test("search_history Answer schema preserves spelling on tried searches", () => {
  const records = [
    {
      name: "search-same",
      specName: "search",
      modelName: "fold3",
      modelType: "@josh/genealogy/archives/fold3",
      attributes: past({ text: "Smith" }),
    },
    {
      name: "search-partly",
      specName: "search",
      modelName: "census-1950",
      modelType: "@josh/genealogy/archives/census-1950",
      attributes: past({ text: "Smith", from: 1850, to: 1860 }),
    },
    {
      name: "search-similar",
      specName: "search",
      modelName: "findagrave",
      modelType: "@josh/genealogy/archives/findagrave",
      attributes: past({ text: "Smyth" }),
    },
  ];
  const found = pastSearches(
    ask("Smith", { from: 1800, to: 1900 }),
    records,
    [],
  );
  const same = found.filter((f) => f.spelling === "same");
  const parsed = searchHistory.resources.answer.schema.parse({
    name: "Smith",
    spellings: [],
    from: 1800,
    to: 1900,
    answered: same.filter((f) => f.gaps.length === 0),
    partly: same.filter((f) => f.gaps.length > 0),
    similar: found.filter((f) => f.spelling === "similar"),
    notTried: [],
    at: "2026-12-01T00:00:00Z",
  });
  assertEquals(parsed.answered.map((t) => t.spelling), ["same"]);
  assertEquals(parsed.partly.map((t) => t.spelling), ["same"]);
  assertEquals(parsed.similar.map((t) => t.spelling), ["similar"]);
});
