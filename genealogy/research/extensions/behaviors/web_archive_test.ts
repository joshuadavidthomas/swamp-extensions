import {
  assertEquals,
  assertRejects,
  assertStringIncludes,
  assertThrows,
} from "jsr:@std/assert@1.0.15";
import { DRIVERS } from "../../../_shared/browse.ts";
import { pastSearches } from "../../../_shared/history.ts";
import {
  dueAt,
  heldBy,
  type Job,
  nextUp,
  settle,
} from "../../../_shared/jobs.ts";
import type { JsonRecord } from "../../../_shared/runtime.ts";
import { ManualSavedSearch } from "../../../_shared/saved_search.ts";
import {
  BUILTIN_PLACES,
  BUILTIN_SITES,
} from "../../../_shared/site_registry.ts";
import { bytes, JPG, PDF, trying } from "../../../_shared/test_http.ts";
import { behavior as web } from "./web_archive.ts";

type Data = JsonRecord;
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
    ({ pathname }) => {
      if (pathname === "/page.pdf") {
        return { type: "application/pdf", body: "<html>Not found</html>" };
      }
      if (pathname === "/robot.jpg") {
        return { body: "<title>Making sure you're not a bot!</title>" };
      }
      if (pathname === "/gone.jpg") {
        return { status: 404 };
      }
      return { type: "application/octet-stream", body: JPG };
    },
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
    const search = ManualSavedSearch.parse(saved("search")[0]);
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
