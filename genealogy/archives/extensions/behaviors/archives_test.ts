import {
  assertEquals,
  assertRejects,
  assertStringIncludes,
  assertThrows,
} from "jsr:@std/assert@1.0.15";
import { DRIVERS } from "../../../_shared/browse.ts";
import { pastSearches } from "../../../_shared/history.ts";
import { wire } from "../../../_shared/http.ts";
import {
  dueAt,
  heldBy,
  type Job,
  nextUp,
  settle,
} from "../../../_shared/jobs.ts";
import { page } from "../../../_shared/html.ts";
import type {
  Context,
  JsonRecord,
  StoredRecord,
} from "../../../_shared/runtime.ts";
import { SavedSearch } from "../../../_shared/saved_search.ts";
import {
  BUILTIN_PLACES,
  BUILTIN_SITES,
} from "../../../_shared/site_registry.ts";
import { behavior as blm, cardsOn, hitsOn, searchUrl } from "./blm_land.ts";
import {
  behavior as virginia,
  casePictures,
  causeOn,
  causesOn,
  LandAnswer,
  landHit,
  laneFor,
  scanBehind,
} from "./library_of_virginia.ts";
import {
  behavior as missouri,
  landPictures,
  recordOn,
  resultsOn,
} from "./missouri_heritage.ts";
import {
  behavior as national,
  formFields,
  numidentFile,
  peopleOn,
  peopleUrl,
  personOn,
} from "./national_archives.ts";
import { behavior as web } from "../../../research/extensions/behaviors/web_archive.ts";

/** Trimmed from real answers. Every name and number in them is made up. */
const sample = (name: string) =>
  Deno.readTextFileSync(new URL(`./testdata/${name}.txt`, import.meta.url));

const PDF = "%PDF-1.5 a scan";
const JPG = "\xff\xd8\xff a picture";
const bytes = (text: string) =>
  Uint8Array.from(text, (c) => c.charCodeAt(0) & 255);

type Data = JsonRecord;
function mockContext(overrides: Partial<Context> = {}): Context {
  const unused = () => {
    throw new Error("unused in test");
  };
  return {
    globalArgs: {},
    definition: { name: "test" },
    signal: new AbortController().signal,
    repoDir: "",
    extensionFile: unused,
    readResource: () => Promise.resolve(null),
    writeResource: (_spec, name) => Promise.resolve({ name }),
    createFileWriter: unused,
    readModelData: () => Promise.resolve([]),
    queryData: () => Promise.resolve([]),
    dataRepository: { getContent: () => Promise.resolve(null) },
    runModel: () => Promise.resolve({ ok: true, resources: [] }),
    ...overrides,
  };
}
type Answer = {
  status?: number;
  type?: string;
  body?: string;
  to?: string;
};
/**
 * Run methods against a store in memory and a made-up web. Waits are written
 * down, not waited for.
 */
async function trying(
  answer: (url: URL, form: URLSearchParams | null) => Answer,
  run: (here: {
    context: Context;
    saved: (spec: string) => Data[];
    names: (spec: string) => string[];
    files: Map<string, Uint8Array>;
    asked: string[];
    waits: number[];
  }) => Promise<void>,
) {
  const store = new Map<string, StoredRecord>();
  const files = new Map<string, Uint8Array>();
  const asked: string[] = [];
  const waits: number[] = [];
  const stored = (spec: string) =>
    [...store.values()].filter((d) => d.specName === spec);
  const context = mockContext({
    definition: { name: "site" },
    readResource: (name) =>
      Promise.resolve(store.get(name)?.attributes ?? null),
    writeResource: (specName, name, attributes) => {
      store.set(name, {
        name,
        specName,
        modelName: "site",
        modelType: "",
        attributes,
      });
      return Promise.resolve({ name });
    },
    readModelData: (_, spec) =>
      Promise.resolve(spec ? stored(spec) : [...store.values()]),
    createFileWriter: (_, name) => ({
      writeAll: (content) => {
        files.set(name, content);
        return Promise.resolve({ name });
      },
      writeText: () => {
        throw new Error("unused in test");
      },
    }),
  });
  const send = wire.send;
  const timer = globalThis.setTimeout;
  wire.send = ({ url, body }) => {
    asked.push(url.href);
    const { status = 200, type = "text/html", body: said = "", to } = answer(
      url,
      body === undefined ? null : new URLSearchParams(body),
    );
    return Promise.resolve({
      status: to ? 302 : status,
      headers: { "content-type": type, location: to },
      bytes: bytes(said),
    });
  };
  // deno-lint-ignore no-explicit-any
  globalThis.setTimeout = ((done: any, ms = 0) => {
    waits.push(ms);
    return timer(done, 0);
  }) as typeof setTimeout;
  try {
    await run({
      context,
      saved: (spec) => stored(spec).map((d) => d.attributes),
      names: (spec) => stored(spec).map((d) => d.name).sort(),
      files,
      asked,
      waits,
    });
  } finally {
    wire.send = send;
    globalThis.setTimeout = timer;
  }
}

const get = (id: string, url: string, over = {}) =>
  web.methods.download.arguments.parse({ id, url, by: "a", ...over });
const open = (url: string, over = {}) =>
  web.methods.open_page.arguments.parse({ url, by: "a", ...over });

Deno.test("web_archive: a refused host is left alone and the others carry on", async () => {
  await trying(
    ({ host }) =>
      host === "shut.example.org"
        ? { status: 403 }
        : { type: "application/pdf", body: `${PDF} from ${host}` },
    async ({ context, saved, names, asked, files }) => {
      const save = web.methods.download.execute;
      await save(get("one", "https://shut.example.org/1.pdf"), context);
      assertEquals(saved("download")[0].status, "refused");
      assertEquals(names("hold"), ["hold-download-shut_example_org"]);
      // The next one there isn't even asked for.
      await assertRejects(
        () => save(get("two", "https://shut.example.org/2.pdf"), context),
        Error,
        "run clear_hold with host shut_example_org",
      );
      assertEquals(asked.length, 1);
      await save(get("three", "https://open.example.net/3.pdf"), context);
      assertEquals([...files.keys()], ["scan-three"]);
      // Pages there may still be read, and a person can lift the hold.
      const again = context.readResource("hold-search-shut_example_org");
      assertEquals(await again, null);
      await web.methods.clear_hold.execute({
        what: "download",
        host: "shut.example.org",
        reason: "Asked them",
      }, context);
      await save(get("two", "https://shut.example.org/2.pdf"), context);
      assertEquals(asked.length, 3);
    },
  );
});

Deno.test("web_archive: each host gets its own rest between requests", async () => {
  await trying(
    () => ({ body: "<title>Index</title><p>Wills</p>" }),
    async ({ context, waits, names }) => {
      const read = web.methods.open_page.execute;
      await read(open("https://a.example.org/1"), context);
      await read(open("https://b.example.org/1"), context);
      assertEquals(waits, []);
      await read(open("https://a.example.org/2"), context);
      assertEquals(waits.length, 1);
      assertEquals(waits[0] > 1000, true);
      assertEquals(names("visit"), [
        "visit-a_example_org",
        "visit-b_example_org",
      ]);
    },
  );
});

Deno.test("web_archive: a redirect answers to the host it leads to", async () => {
  await trying(
    ({ host }) =>
      host === "old.example.org"
        ? { to: "https://new.example.org/file.pdf" }
        : { status: 429 },
    async ({ context, names, asked }) => {
      const save = web.methods.download.execute;
      await save(get("one", "https://old.example.org/file.pdf"), context);
      assertEquals(names("hold"), ["hold-download-new_example_org"]);
      assertEquals(names("visit").length, 2);
      await assertRejects(
        () => save(get("two", "https://old.example.org/b.pdf"), context),
        Error,
        "new_example_org",
      );
      assertEquals(asked.at(-1), "https://old.example.org/b.pdf");
    },
  );
  await trying(
    () => ({ to: "https://www.fold3.com/image/1" }),
    async ({ context }) => {
      await assertRejects(
        () =>
          web.methods.open_page.execute(
            open("https://old.example.org/"),
            context,
          ),
        Error,
        "Use fold3",
      );
    },
  );
});

Deno.test("web_archive: only a real picture or PDF is a scan", async () => {
  await trying(
    ({ pathname }) =>
      pathname === "/page.pdf"
        ? { type: "application/pdf", body: "<html>Not found</html>" }
        : pathname === "/robot.jpg"
        ? { body: "<title>Making sure you're not a bot!</title>" }
        : pathname === "/gone.jpg"
        ? { status: 404 }
        : { type: "application/octet-stream", body: JPG },
    async ({ context, saved, names, files }) => {
      const save = web.methods.download.execute;
      const at = "https://a.example.org";
      await save(get("page", `${at}/page.pdf`), context);
      await save(get("gone", `${at}/gone.jpg`), context);
      const [page, gone] = saved("download");
      assertStringIncludes(String(page.reason), "not a picture or PDF");
      assertStringIncludes(String(gone.reason), "404");
      // Neither says the site is shut.
      assertEquals(names("hold"), []);
      await save(get("good", `${at}/good.jpg`), context);
      assertEquals([...files.keys()], ["scan-good"]);
      assertEquals(String(saved("download")[2].sha256).length, 64);
      await save(get("robot", `${at}/robot.jpg`), context);
      assertEquals(names("hold"), ["hold-download-a_example_org"]);
    },
  );
});

Deno.test("web_archive: the same file is noticed and an ID means one address", async () => {
  await trying(
    () => ({ type: "application/pdf", body: PDF }),
    async ({ context, saved, asked }) => {
      const save = web.methods.download.execute;
      const at = "https://a.example.org";
      await save(get("one", `${at}/1.pdf`), context);
      await save(get("one", `${at}/1.pdf`), context);
      assertEquals(asked.length, 1);
      await assertRejects(
        () => save(get("one", `${at}/2.pdf`), context),
        Error,
        "Choose another ID",
      );
      await assertRejects(
        () => save(get("two", `${at}/1.pdf`), context),
        Error,
        "already saved as one",
      );
      // Another address with the very same file in it.
      await save(get("three", `${at}/3.pdf`), context);
      assertEquals(saved("download").map((d) => d.sameAs), [undefined, "one"]);
    },
  );
});

Deno.test("web_archive: a page keeps its words, its links and how it arrived", async () => {
  const html =
    `<!DOCTYPE html><html><head><title>Will index</title><script>let a</script></head>
     <body><h1>Wills</h1><p>Person, Example &amp; wife</p>
     <a href="/scan/1.pdf">Scan</a> <a href="mailto:x@example.org">Write</a>
     <a href="http://192.168.0.1/">Router</a></body></html>`;
  await trying((_, form) => ({
    body: form ? html.replace("Wills", form.get("name")!) : html,
  }), async ({ context, saved, files }) => {
    const read = web.methods.open_page.execute;
    await read(open("https://a.example.org/wills"), context);
    const [page] = saved("page");
    assertEquals(
      [page.title, page.text],
      ["Will index", "Wills\nPerson, Example & wife\nScan Write Router"],
    );
    assertEquals(page.links, [
      { url: "https://a.example.org/scan/1.pdf", text: "Scan" },
    ]);
    assertEquals([...files.values()], [bytes(html)]);
    await read(
      open("https://a.example.org/wills", { form: { name: "Deeds" } }),
      context,
    );
    assertStringIncludes(String(saved("page")[1].text), "Deeds");
  });
  assertThrows(() => open("http://localhost:8080/"));
  assertThrows(() => open("file:///etc/passwd"));
  assertThrows(() =>
    open("https://a.example.org/", { form: { a: "b" }, browser: true })
  );
});

Deno.test("web_archive: a check for robots pauses that host, a sign-in link doesn't", async () => {
  await trying(
    ({ host }) => ({
      body: host === "a.example.org"
        ? "<title>Just a moment...</title>"
        : `<title>Archive</title><a href="/in">Sign in</a>${
          "<p>Records</p>".repeat(90)
        }`,
    }),
    async ({ context, names }) => {
      const read = web.methods.open_page.execute;
      await read(open("https://a.example.org/"), context);
      await read(open("https://b.example.org/"), context);
      assertEquals(names("hold"), ["hold-search-a_example_org"]);
      assertEquals(names("page").length, 1);
    },
  );
});

Deno.test("web_archive: the browser is asked only when told to, and checked after", async () => {
  const before = Deno.env.get("GENEALOGY_BROWSER_DRIVER");
  Deno.env.set("GENEALOGY_BROWSER_DRIVER", "fake");
  let address = "http://127.0.0.1/admin";
  DRIVERS.fake = {
    run: () =>
      Promise.resolve({
        address,
        status: 200,
        said: { title: "A", text: "b", links: [], cut: false },
      }),
    downloadsFolder: () => "",
    isOffline: () => false,
  };
  try {
    await trying(() => ({}), async ({ context, names, asked }) => {
      const read = () =>
        web.methods.open_page.execute(
          // An address and not a name, so nothing has to be looked up.
          open("https://93.184.216.34/", { browser: true }),
          context,
        );
      await assertRejects(read, Error, "private network");
      assertEquals(names("page"), []);
      address = "https://93.184.216.34/home";
      await read();
      assertEquals([names("page").length, asked.length], [1, 0]);
    });
  } finally {
    delete DRIVERS.fake;
    if (before === undefined) Deno.env.delete("GENEALOGY_BROWSER_DRIVER");
    else Deno.env.set("GENEALOGY_BROWSER_DRIVER", before);
  }
});

Deno.test("web_archive: a search that found nothing is remembered under its host", async () => {
  await trying(() => ({}), async ({ context, saved, names }) => {
    const log = (over = {}) =>
      web.methods.log_search.execute(
        web.methods.log_search.arguments.parse({
          url: "https://wills.example.org/search",
          text: "Example Person",
          place: "Any County, Ohio",
          from: 1800,
          to: 1850,
          total: 0,
          by: "a",
          ...over,
        }),
        context,
      );
    await log();
    const search = SavedSearch.parse(saved("search")[0]);
    assertEquals(
      [search.status, search.total, search.site],
      ["complete", 0, "wills.example.org"],
    );
    const found = pastSearches(
      {
        name: "Example Person",
        spellings: [],
        place: "Any County, Ohio",
        from: 1810,
        to: 1820,
      },
      [{
        name: names("search")[0],
        specName: "search",
        modelName: "web-archive",
        modelType: "@josh/genealogy/web-archive",
        attributes: search,
      }],
      [],
    );
    assertEquals([found.length, found[0].gaps], [1, []]);
    // Elsewhere it is another search. Refused, it says nothing and is a hold.
    await log({ url: "https://deeds.example.org/", total: 9 });
    assertEquals(saved("search")[1].status, "partial");
    await log({
      url: "https://shut.example.org/",
      total: null,
      blocked: "Come back later",
    });
    assertEquals(saved("search")[2].status, "blocked");
    assertEquals(names("hold"), ["hold-search-shut_example_org"]);
    assertThrows(() =>
      web.methods.log_search.arguments.parse({
        url: "https://a.example.org/",
        text: "x",
        total: null,
        by: "a",
      })
    );
  });
});

const job = (
  site: string,
  method: string,
  args: Data,
): Job => ({
  id: `${site}-${method}-${Object.values(args).join()}`,
  site,
  method,
  arguments: args,
  questions: [],
  urgent: false,
  by: "a",
  at: "2026-01-01T00:00:00Z",
});

Deno.test("the queue passes over only the host that refused", () => {
  const shut = job("web-archive", "download", { url: "https://a.org/1.pdf" });
  const fine = job("web-archive", "download", { url: "https://b.org/1.pdf" });
  const until = "2026-06-01T01:00:00Z";
  const holds = { "download-a_org": until };
  assertEquals(dueAt(shut, null, holds), until);
  const at = new Date("2026-06-01T00:00:00Z");
  assertEquals(nextUp([shut, fine], new Map(), holds, at), fine);
  assertEquals(
    [
      job("national-archives", "download", { id: "1/2" }),
      job("national-archives", "search_numident", {}),
      job("library-of-virginia", "download", { id: "land/alma1/1" }),
      job("library-of-virginia", "open_case", { id: "003-1817-002" }),
      job("missouri-heritage", "search", {}),
      job("fold3", "download", { id: "1" }),
    ].map((j) => heldBy(j)),
    [
      "download-catalog",
      "search-aad",
      "download-land",
      "search-chancery",
      "search",
      "download",
    ],
  );
  // A hold isn't the job's fault, so it costs no try.
  const state = settle(shut, null, {
    ok: true,
    saved: [
      { specName: "download", attributes: { status: "refused" } },
      { specName: "hold", attributes: { until, reason: "403" } },
    ].map((d) => ({ name: d.specName, modelName: "", modelType: "", ...d })),
  }, at);
  assertEquals([state.status, state.tries, state.notBefore], [
    "waiting",
    0,
    until,
  ]);
});

Deno.test("web-archive takes jobs but isn't a place someone could be missing from", () => {
  assertEquals("web-archive" in BUILTIN_SITES, true);
  assertEquals(BUILTIN_PLACES.includes("web-archive"), false);
  assertEquals(BUILTIN_PLACES.includes("missouri-heritage"), true);
});

const catalogAnswer = (records: Data[], total = records.length) =>
  JSON.stringify({
    body: {
      hits: {
        total: { value: total },
        hits: records.map((record) => ({ _source: { record } })),
      },
    },
  });
const record = {
  naId: 111,
  title: "Pension File of Example Person",
  levelOfDescription: "fileUnit",
  coverageStartDate: { year: 1800, logicalDate: "1800-01-01" },
  ancestors: [
    { naId: 2, title: "Pension Files", distance: 1 },
    {
      naId: 1,
      title: "Records of an Office",
      distance: 2,
      recordGroupNumber: 15,
    },
  ],
  digitalObjects: [{
    objectId: "222",
    objectFilename: "a.jpg",
    objectType: "Image (JPG)",
    objectUrl: "https://catalog.archives.gov/medialz/a.jpg",
  }],
};

Deno.test("National Archives: the Catalog is searched, opened and saved from", async () => {
  await trying(
    (url) =>
      url.pathname.endsWith(".jpg") ? { type: "image/jpeg", body: JPG } : {
        type: "application/json",
        body: url.searchParams.get("q") === "nobody"
          ? catalogAnswer([])
          : catalogAnswer([record]),
      },
    async ({ context, saved, files, asked }) => {
      const { search, open_record, download } = national.methods;
      const look = (text: string, over = {}) =>
        search.execute(
          search.arguments.parse({ text, by: "a", ...over }),
          context,
        );
      await look('"Example Person"', {
        from: 1790,
        to: 1810,
        within: "300022",
      });
      const sent = new URL(asked[0]).searchParams;
      assertEquals(
        ["q", "startDate", "endDate", "ancestorNaId"].map((k) => sent.get(k)),
        ['"Example Person"', "1790", "1810", "300022"],
      );
      assertEquals((saved("search")[0].hits as Data[])[0], {
        id: "111",
        title: "Pension File of Example Person",
        url: "https://catalog.archives.gov/id/111",
        date: {
          raw: "1800-01-01",
          kind: "exact",
          start: { year: 1800 },
          sort: "1800",
        },
        preview:
          "fileUnit | 1800-01-01 | 1 online | Record Group 15: Records of an Office | Pension Files",
        isNew: true,
      });
      await look("nobody");
      const none = saved("search")[1];
      assertEquals([none.status, none.total], ["complete", 0]);
      await open_record.execute({ id: "111", by: "a", again: false }, context);
      const images = saved("record")[0].images as Data[];
      assertEquals(images[0].id, "111/222");
      await download.execute({ id: "111/222", by: "a" }, context);
      assertEquals([...files.keys()], ["scan-111-222"]);
      await assertRejects(
        () => download.execute({ id: "111/9", by: "a" }, context),
        Error,
        "no picture 9",
      );
    },
  );
});

Deno.test("National Archives: a key goes in a header, to the official address", async () => {
  await trying(
    () => ({ type: "application/json", body: catalogAnswer([record]) }),
    async ({ context, asked, saved }) => {
      const send = wire.send;
      const keys: (string | undefined)[] = [];
      wire.send = (r) => {
        keys.push(r.headers["x-api-key"]);
        return send(r);
      };
      const { search } = national.methods;
      await search.execute(search.arguments.parse({ text: "x y", by: "a" }), {
        ...context,
        globalArgs: { catalogKey: "k" },
      });
      assertEquals(keys, ["k"]);
      assertEquals(new URL(asked[0]).pathname, "/api/v2/records/search");
      assertEquals(JSON.stringify(saved("search")).includes('"k"'), false);
    },
  );
});

Deno.test("National Archives: a database is asked again until it stops saying wait", async () => {
  let pages = 0;
  await trying(
    ({ pathname }) => ({
      body: sample(
        pathname.includes("fielded")
          ? "aad-form"
          : pages++ % 2 === 0
          ? "aad-wait"
          : "aad-results",
      ),
    }),
    async ({ context, saved, asked, names }) => {
      const { search_numident } = national.methods;
      await search_numident.execute(
        search_numident.arguments.parse({
          kind: "death",
          last: "Person",
          first: "Example",
          by: "a",
        }),
        context,
      );
      const [search] = saved("search");
      assertEquals([search.status, search.total], ["complete", 2]);
      const text = JSON.stringify(search);
      assertStringIncludes(text, "LAST NAME: PERSON");
      assertEquals(text.includes("000000000"), false);
      assertEquals(
        (search.hits as Data[])[0].id,
        "3406/1",
      );
      const sent = new URL(asked[1]).searchParams;
      assertEquals(
        [sent.get("dt"), sent.get("txt_31423"), sent.get("nfo_31423")],
        ["3406", "Person", "V,21,1900"],
      );
      assertEquals(sent.get("sc")!.startsWith("31405,"), true);
      assertEquals(names("visit"), ["visit-aad"]);
    },
  );
});

Deno.test("National Archives: a search the database ignored is an error", () => {
  const none = page(sample("aad-none"));
  assertEquals(peopleOn(none, 3400, { "LAST NAME": "ZZYZXQV" }).total, 0);
  assertThrows(
    () => peopleOn(none, 3400, { "LAST NAME": "X", "FIRST NAME": "Y" }),
    Error,
    "ignored FIRST NAME",
  );
  // It writes "1 partial record" for one.
  const one = page(
    sample("aad-none").replace(/0\s+partial records/, "1 partial record"),
  );
  assertEquals(peopleOn(one, 3400, { "LAST NAME": "ZZYZXQV" }).total, 1);
  const form = formFields(page(sample("aad-form")));
  assertThrows(
    () => peopleUrl(3400, form, { "DATE OF BIRTH (MONTH)": "1" }),
    Error,
    "It takes: FIRST NAME, LAST NAME, DATE OF BIRTH (YEAR)",
  );
  const years = peopleUrl(3400, form, { "date of birth (year)": "1890-1900" })
    .searchParams;
  assertEquals(
    [years.get("op_31394"), years.getAll("txt_31394")],
    ["8", ["1890", "1900"]],
  );
});

Deno.test("National Archives: a person's page is kept without their number", () => {
  const fields = personOn(page(sample("aad-person")));
  assertEquals(fields.map((f) => f.title), [
    "FIRST NAME",
    "DATE OF BIRTH (MONTH)",
    "MOTHER'S FIRST NAME",
    "FATHER'S LAST NAME",
    "STATE OR FOREIGN COUNTRY OF BIRTH",
  ]);
  assertEquals(fields[1], {
    title: "DATE OF BIRTH (MONTH)",
    value: "12",
    meaning: "December",
  });
  assertEquals(
    (["A", "b", "Q", "Z", "'t Hoen"] as const).map((n) =>
      numidentFile("application", n)
    ),
    [3446, 3446, 3433, 3435, 3435],
  );
});

Deno.test("Missouri: a search posts its form and reads the results", async () => {
  await trying(
    (url, form) =>
      form ? { to: `${url.pathname}/Results` } : {
        body: sample(
          url.pathname.endsWith("Results") ? "mo-deaths" : "mo-form",
        ),
      },
    async ({ context, saved, asked }) => {
      const { search } = missouri.methods;
      const send = wire.send;
      const forms: (string | undefined)[] = [];
      wire.send = (r) => {
        if (r.body) forms.push(r.body);
        return send(r);
      };
      const look = (over = {}) =>
        search.execute(
          search.arguments.parse({
            collection: "deaths",
            last: "Person",
            county: "Adair",
            by: "a",
            ...over,
          }),
          context,
        );
      await look({ from: 1930 });
      const sent = new URLSearchParams(forms[0]);
      assertEquals(
        ["LastName", "CountyName", "BeginYear", "LNSearchMethod"]
          .map((k) => sent.get(k)),
        ["Person", "2", "1930", "Contains"],
      );
      const [found] = saved("search");
      assertEquals([found.status, found.total], ["complete", 2]);
      assertEquals((found.hits as Data[])[1].id, "deaths/1945_00000002");
      // A county it doesn't have is never sent.
      await look({ county: "Nowhere" });
      assertStringIncludes(String(saved("search")[1].reason), "Adair");
      assertEquals([forms.length, asked.length], [1, 4]);
    },
  );
});

Deno.test("Missouri: every collection's results and pages can be read", () => {
  const base =
    "https://s1.sos.mo.gov/Records/Archives/ArchivesMvc/Soldiers/Results";
  const read = (
    name: string,
    collection: Parameters<typeof resultsOn>[2],
  ) => resultsOn(sample(name), base, collection);
  assertEquals(read("mo-none", "deaths").total, 0);
  assertEquals(resultsOn("<main>Error</main>", base, "deaths").total, null);
  const deaths = read("mo-deaths", "deaths").hits[0];
  assertEquals(deaths.id, "deaths/1941_00000001");
  assertStringIncludes(deaths.preview, "certificate 10001");
  const [soldier] = read("mo-soldiers", "soldiers").hits;
  assertEquals(soldier.id.startsWith("soldiers/World_War_I/"), true);
  missouri.methods.download.arguments.parse({ id: soldier.id, by: "a" });
  const [land] = read("mo-land", "land").hits;
  assertStringIncludes(land.title, "Person, Example - Purchaser; Neighbor");
  assertEquals(read("mo-early", "early-deaths").hits.map((h) => h.id), [
    "early/1",
    "early/2",
  ]);
  const card = recordOn(sample("mo-soldier-detail"), base);
  assertEquals(card.fields[0], {
    name: "Name",
    value: "Person, Example J.",
  });
  assertEquals(card.picture?.endsWith(".pdf"), true);
  const early = recordOn(sample("mo-early-detail"), base);
  assertEquals(early.fields[0], { name: "County", value: "St. Louis" });
  assertEquals(early.picture, null);
});

Deno.test("Missouri: pictures come from the archive's own folder", () => {
  // It sends the list as text inside text.
  const list = [{
    ImageID: 1,
    ImageName: "A_0008.pdf",
    FolderName: "TSLP/V03",
  }];
  assertEquals(landPictures(JSON.stringify(JSON.stringify(list))), [
    "https://www.sos.mo.gov/images/archives/land/TSLP/V03/A_0008.pdf",
  ]);
  assertThrows(() =>
    landPictures(JSON.stringify([{ ImageName: "../x", FolderName: "a" }]))
  );
  const asks = (over: Data) =>
    missouri.methods.search.arguments.safeParse({
      last: "Person",
      by: "a",
      ...over,
    }).success;
  assertEquals(asks({ collection: "deaths", relative: "Father" }), true);
  // Better an error than a filter that does nothing.
  assertEquals(asks({ collection: "soldiers", county: "Adair" }), false);
  assertEquals(asks({ collection: "early-deaths", from: 1890 }), false);
});

Deno.test("Virginia: chancery causes are searched, opened and saved from", async () => {
  await trying(
    (url, form) =>
      url.pathname.endsWith(".pdf") ? { type: "application/pdf", body: PDF } : {
        body: sample(
          url.pathname.includes("case_images")
            ? "va-images"
            : url.pathname.includes("case_detail")
            ? "va-case"
            : form?.get("surname1") === "Nobody"
            ? "va-none"
            : form
            ? "va-causes"
            : "va-form",
        ),
      },
    async ({ context, saved, files, names }) => {
      const { search_chancery, open_case, download } = virginia.methods;
      const look = (over = {}) =>
        search_chancery.execute(
          search_chancery.arguments.parse({ last: "Person", by: "a", ...over }),
          context,
        );
      await look({ county: "Albemarle" });
      const [found] = saved("search");
      assertEquals([found.status, found.total], ["complete", 2]);
      assertEquals((found.hits as Data[])[0], {
        id: "003-1780-009",
        title: "Example Person v. Other Neighbor",
        url:
          "https://old.lva.virginia.gov/chancery/case_detail.asp?CFN=003-1780-009",
        preview: "Locality: ALBEMARLE CO | Index Number: 1780-009",
        isNew: true,
      });
      await look({ last: "Nobody" });
      assertEquals(saved("search")[1].total, 0);
      // Its answer has to say it looked in the county.
      await look({ last: "Nobody", county: "Albemarle" });
      assertEquals(saved("search")[2].status, "failed");
      await open_case.execute(
        { id: "003-1817-002", by: "a", again: false },
        context,
      );
      assertEquals(saved("cause")[0].pictures, 3);
      const id = "chancery/003-1817-002/2";
      await download.execute({ id, by: "a" }, context);
      assertEquals([...files.keys()], ["scan-chancery-003-1817-002-2"]);
      assertStringIncludes(String(saved("download")[0].url), "_0002.pdf");
      assertEquals(names("visit"), ["visit-chancery"]);
    },
  );
});

Deno.test("Virginia: a cause's page is read by its headings", () => {
  const fields = Object.fromEntries(
    causeOn(sample("va-case")).map((f) => [f.name, f.value]),
  );
  assertEquals(fields.Locality, "ALBEMARLE CO");
  assertEquals(fields["Plaintiff(s)"], "Example H Person");
  assertEquals(fields["Surname(s)"], "Person; Third; Neighbor");
  assertEquals(casePictures(sample("va-images")).length, 3);
  assertEquals(causesOn("<body>Server error</body>").total, null);
  const asks = (over: Data) =>
    virginia.methods.search_chancery.arguments.safeParse({ by: "a", ...over })
      .success;
  assertEquals(asks({ county: "Albemarle" }), false);
  assertEquals(asks({ last: "Person", first: "Example" }), false);
  assertEquals(
    asks({ last: "Person", first: "Example", side: "defendant" }),
    true,
  );
});

Deno.test("Virginia: a land grant's link leads to its scan", () => {
  const { docs } = LandAnswer.parse({
    info: { total: 1 },
    docs: [{
      pnx: {
        display: {
          title: ["Land grant 3 May 1786."],
          creationdate: ["1786 - 0503"],
          description: ["Location: Any County."],
        },
        control: { recordid: ["alma1"] },
        addata: { url: ["http://image.lva.virginia.gov/cgi-bin/GetLONN.pl"] },
      },
    }],
  });
  assertEquals(landHit(docs[0]).id, "land/alma1");
  const at = (path: string) =>
    new URL(path, "https://image.lva.virginia.gov/cgi-bin/");
  const viewer = at("drawer?dir=/LONN/LO-3/067/067&image_number=0226");
  assertEquals(
    [1, 2].map((n) => scanBehind(viewer, n)),
    [
      "https://image.lva.virginia.gov/LONN/LO-3/067/067_0226.tif",
      "https://image.lva.virginia.gov/LONN/LO-3/067/067_0227.tif",
    ],
  );
  assertStringIncludes(scanBehind(at("/LONN/1/375_0999.tif"), 2), "_1000.tif");
  assertThrows(() => scanBehind(at("/LONN/1/2.pdf"), 2), Error, "one file");
  assertThrows(() => scanBehind(at("/index.html"), 1), Error, "not to a scan");
  assertEquals(
    [laneFor("download", "land/alma1/1"), laneFor("open_case", "003-1817-002")],
    ["land", "chancery"],
  );
});

/** As the page's text comes out, cut down. */
const patents = `1-2 of 2 results
View Details
Patent Details:
Name(s):
EXAMPLE PERSON (Patentee)
Date:
11-01-1859
State:
Missouri
County:
Lawrence
Document#:
25508
Document Type:
State Volume
Accession #:
STA-MO0000__.001
Page Count:
1
Land Description:
Meridian\tTownship\tRange\tSection(s)\tSubdivision
5th PM\t0290N\t0250W\t7\tNESE
View Details
Survey Details:
Name(s):
OTHER PERSON
Document Type:
Original Survey
Survey Title:
-----
Approved/Accepted Date:
-----
State:
Missouri
Land Description:
Meridian\tTownship\tRange\tBoundary
5th PM\t0630N\t0140W\tSubdivisional`;

Deno.test("BLM: cards on the page are matched with their numbers, or not at all", () => {
  const [patent, survey] = hitsOn({ body: patents, ids: ["11", "22"] });
  assertEquals([patent.id, patent.title], ["11", "EXAMPLE PERSON (Patentee)"]);
  assertStringIncludes(patent.preview, "Lawrence, Missouri");
  assertStringIncludes(patent.preview, "5th PM 0290N 0250W 7 NESE");
  // A survey's name is the surveyor's.
  assertEquals(
    survey.title,
    "Original Survey: 5th PM 0630N 0140W Subdivisional",
  );
  assertStringIncludes(survey.preview, "surveyor OTHER PERSON");
  assertThrows(() => hitsOn({ body: patents, ids: ["11"] }), Error, "for 1");
  assertEquals(cardsOn("1-0 of 0 results"), []);
});

Deno.test("BLM: a search asks for the exact name unless told otherwise", () => {
  const asks = (over: Data) =>
    decodeURIComponent(
      searchUrl(blm.methods.search.arguments.parse({ by: "a", ...over })).hash,
    );
  assertStringIncludes(
    asks({ name: "Example Person", state: "mo" }),
    's-name="Example+Person"&documenttype=Patent&geostatecodes=MO',
  );
  assertStringIncludes(
    asks({ name: "Example Person", loose: true }),
    "s-name=Example+Person&",
  );
  for (
    const bad of [
      {},
      { county: "Adair" },
      { kind: "survey", name: "Person" },
      { name: "Person", state: "Missouri" },
    ]
  ) {
    assertEquals(
      blm.methods.search.arguments.safeParse({ by: "a", ...bad }).success,
      false,
    );
  }
});
