import { assertEquals, assertStringIncludes } from "jsr:@std/assert@1.0.15";
import { linesFor } from "../../../archives/census-1950/extensions/behaviors/census_1950.ts";
import {
  PHOTOS,
  Search,
  searchUrl,
} from "../../../archives/findagrave/extensions/behaviors/findagrave.ts";
import { couldBeSameName } from "../../../_shared/names.ts";
import { buildFile, type ByOwner } from "../../../_shared/file.ts";
import type {
  Context,
  JsonRecord,
  StoredRecord,
} from "../../../_shared/runtime.ts";
import { BUILTIN_SITES } from "../../../_shared/site_registry.ts";
import {
  behavior as indexBehavior,
  enslavedPage,
  enslavedPeople,
  sharedNames,
  sharedPage,
} from "./index.ts";

type Named = [name: string, role: string, over?: JsonRecord];
const item = (
  modelName: string,
  specName: string,
  attributes: JsonRecord,
): StoredRecord => ({
  modelType: "",
  name: specName,
  specName,
  modelName,
  attributes,
});
const record = (
  name: string,
  citation: JsonRecord,
  names: Named[],
): [string, StoredRecord[]] => [name, [
  item(name, "citation", { title: name, form: "image", ...citation }),
  ...names.map(([n, role, over], i) =>
    item(name, "name", {
      id: `${name}#m${i + 1}`,
      name: n,
      role,
      details: "",
      living: false,
      ...over,
    })
  ),
]];
const file = (
  records: [string, StoredRecord[]][],
  people: ByOwner = new Map(),
  claims: ByOwner = new Map(),
) => buildFile(people, new Map(records), claims, []);

Deno.test("enslaved people are listed by record, as written, with who held them", () => {
  const index = enslavedPeople(
    file([
      record("sale-1840", { date: "1840" }, [
        ["Jane Roe", "buyer"],
        ["Sukey", "enslaved", { details: "$400 | age 9", heldBy: "Jno. Roe" }],
      ]),
      record("will-1824", { date: "1824", place: "Any County, Ohio" }, [
        ["John Example", "testator"],
        ["Reubin", "enslaved"],
        ["Hidden", "enslaved", { living: true }],
      ]),
      record("list-1830", { date: "1830" }, [
        ["A One", "owner"],
        ["B Two", "owner"],
        ["C Three", "slaveholder"],
        ["D Four", "slave owner"],
        ["Peter", "slave"],
      ]),
      record("deed-1850", { date: "1850" }, [["Ann Other", "witness"]]),
    ]),
    "now",
  );
  assertEquals(
    index.records.map((r) =>
      r.people.map((p) => [r.record, p.name, p.heldBy, p.heldByFrom])
    ).flat(),
    [
      ["will-1824", "Reubin", "John Example", "role"],
      // Two owners: the record alone doesn't say which.
      ["list-1830", "Peter", "", ""],
      ["sale-1840", "Sukey", "Jno. Roe", "stated"],
    ],
  );
  const page = enslavedPage(index);
  assertStringIncludes(page, "| Sukey | Jno. Roe | $400 \\| age 9 |");
  assertStringIncludes(page, "| Peter | not recorded |");
  assertStringIncludes(page, "**Not settled:**");
  assertEquals(page.includes("Hidden"), false);
});

Deno.test("names match across word order, short forms and small slips only", () => {
  for (
    const [a, b, same] of [
      ["Roberts William", "Wm. Roberts", true],
      ["James B Carter", "J. B. Carter", true],
      ["James Carter", "James B. Carter", true],
      ["James B Carter", "James C Carter", false],
      ["Mary Carter", "Mark Carter", false],
      ["Cornelius Low", "Cornelia Low", false],
      ["Dabney Hollis", "Dabney Holliss", true],
      ["Mary", "Mary Carter", false],
      ["J B", "James Brown", false],
    ] as const
  ) assertEquals(couldBeSameName(a, b), same, `${a} / ${b}`);
});

Deno.test("shared names leave out our own people, copies, the enslaved and the living", () => {
  const people: ByOwner = new Map([["ann-example", [
    item("ann-example", "profile", {
      name: "Ann Example",
      variants: ["Ann Exampel"],
    }),
  ]]]);
  const claims: ByOwner = new Map([["who", [
    item("who", "proposal", {
      reason: "r",
      statement: {
        kind: "is",
        subject: "bond-1846#m1",
        object: "ann-example",
      },
    }),
  ]]]);
  const place = "Any County, Ohio";
  const all = file(
    [
      record("bond-1846", { date: "1846", place }, [
        ["A. E.", "administrator"],
        ["James B Carter", "surety"],
        ["Dabney Carter", "surety"],
        ["Henry Low", "enslaved"],
        ["Pat Now", "witness", { living: true }],
      ]),
      record("deed-1850", { date: "1850", place: `Town, ${place}` }, [
        ["Ann Exampel", "seller"],
        ["Jas. Carter", "witness"],
        ["Henry Low", "enslaved"],
        ["Pat Now", "witness", { living: true }],
      ]),
      record("deed-copy", { date: "1850", place, copyOf: "deed-1850" }, [
        ["Solo Witness", "witness"],
      ]),
      record("tax-1851", { date: "1851" }, [["Una Far", "neighbor"]]),
      record("tax-1852", { date: "1852" }, [["Far Una", "neighbor"]]),
    ],
    people,
    claims,
  );
  const overlap = sharedNames(all, null, "now");
  assertEquals(overlap.people.map((p) => [p.names, p.years, p.counties]), [
    [["James B Carter", "Jas. Carter"], "1846 to 1850", [place]],
    [["Una Far", "Far Una"], "1851 to 1852", []],
  ]);
  // Una comes last in one record, but she isn't a surname.
  assertEquals(overlap.surnames.map((s) => s.surname), ["Carter"]);
  assertEquals(overlap.surnames[0].seen.length, 3);
  assertEquals(overlap.counties, [{
    county: place,
    records: [
      { record: "bond-1846", date: "1846" },
      { record: "deed-1850", date: "1850" },
    ],
  }]);
  assertEquals(overlap.leftOut.length, 2);
  assertEquals(sharedPage(overlap).includes("Pat Now"), false);
  // Around one person: only names in records tied to them.
  assertEquals(
    sharedNames(all, "ann-example", "now").people.map((p) => p.names[0]),
    ["James B Carter"],
  );
});

Deno.test("a copy and its original count as one record", () => {
  const w: Named[] = [["Solo Witness", "witness"]];
  assertEquals(
    sharedNames(
      file([record("a", {}, w), record("b", { copyOf: "a" }, w)]),
      null,
      "now",
    ).people,
    [],
  );
});

Deno.test("a 1950 census page counts only when one line has the whole name", () => {
  const page = {
    state: "Ohio",
    county: "Any",
    ed: "1-1",
    image: "x.jpg",
    names: [{ row: 1, name: "Example John" }, { row: 2, name: "Smith Ann" }],
    transcribe: [{ row: 3, name: "Smyth, John" }],
  };
  assertEquals(linesFor("John Smith", page), ["Smyth, John, line 3"]);
  assertEquals(linesFor("Ann Example", page), []);
});

Deno.test("Find a Grave takes only the year ranges that work", () => {
  const ask = { last: "Example", died: 1900, by: "t" };
  assertEquals(Search.safeParse({ ...ask, within: 2 }).success, false);
  assertEquals(
    Search.safeParse({ ...ask, place: "x", cemetery: "1" }).success,
    false,
  );
  const url = searchUrl(Search.parse({ ...ask, within: 10 }), "county_1");
  assertEquals(url.searchParams.get("locationId"), "county_1");
  assertEquals(url.searchParams.get("deathyearfilter"), "10");
  assertEquals(
    searchUrl(Search.parse({ ...ask, cemetery: "12" })).pathname,
    "/cemetery/12/memorial-search",
  );
});

Deno.test("a memorial's photos are all listed, and any the page held back are counted", async () => {
  const photo = (id: number, type: string) =>
    JSON.stringify({
      __typename: "Photo",
      id: String(id),
      path: `https://images.findagrave.com/${id}.jpg`,
      dateCreated: "1 Jan 2001",
      caption: id === 25 ? 'A "death" {certificate}' : null,
      type,
      contributor: { __typename: "Contributor", id: "9" },
      nowShowing: "<b><span class='photosCount'>27</span></b>",
    });
  // The browser script itself, run against a made-up page.
  const run = (scripts: string[]) =>
    new Function("page", "document", `${PHOTOS} return photos();`)(
      { evaluate: (f: () => unknown) => Promise.resolve(f()) },
      { scripts: scripts.map((textContent) => ({ textContent })) },
    );
  const list = Array.from(
    { length: 25 },
    (_, i) => photo(i + 1, i === 24 ? "Other" : "Grave"),
  );
  const data = `x = { photos: [${list.join(",")}] };`;
  // The same data in two scripts isn't twice the photos.
  const found = await run([data, "var other = 1;", data]);
  assertEquals(found.list.length, 25);
  assertEquals(found.said, 27);
  assertEquals(found.list[24], {
    id: "25",
    path: "https://images.findagrave.com/25.jpg",
    caption: 'A "death" {certificate}',
    type: "Other",
  });
  assertEquals(await run(["nothing"]), { list: [], said: 0 });
});

Deno.test("each site's name in the registry maps to its canonical Swamp type", () => {
  for (const [name, site] of Object.entries(BUILTIN_SITES)) {
    const expected = name === "web-archive"
      ? "@josh/genealogy/web-archive"
      : `@josh/genealogy/archives/${name}`;
    assertEquals(site.modelType, expected);
  }
});

Deno.test("shared_names with about: 'page' uses distinct resource and file names from unfiltered shared-page", async () => {
  const resources: string[] = [];
  const files: string[] = [];
  const unused = () => {
    throw new Error("unused in test");
  };
  const personRecords: StoredRecord[] = ["page", "ann", "ann-page"].map(
    (modelName) => ({
      modelType: "@josh/genealogy/person",
      name: "profile",
      specName: "profile",
      modelName,
      attributes: { name: `Example ${modelName}` },
    }),
  );
  const context: Context = {
    globalArgs: {},
    definition: { name: "index" },
    signal: new AbortController().signal,
    repoDir: "",
    extensionFile: unused,
    readResource: () => Promise.resolve(null),
    writeResource: (_spec, name) => {
      resources.push(name);
      return Promise.resolve({ name });
    },
    createFileWriter: (_spec, name) => ({
      writeAll: unused,
      writeText: () => {
        files.push(name);
        return Promise.resolve({ name });
      },
    }),
    readModelData: () => Promise.resolve([]),
    queryData: (q) =>
      Promise.resolve(
        q.includes("@josh/genealogy/person") ? personRecords : [],
      ),
    dataRepository: { getContent: () => Promise.resolve(null) },
    runModel: () => Promise.resolve({ ok: true, resources: [] }),
  };

  await indexBehavior.methods.shared_names.execute({}, context);
  await indexBehavior.methods.shared_names.execute({ about: "page" }, context);
  await indexBehavior.methods.shared_names.execute({ about: "ann" }, context);
  await indexBehavior.methods.shared_names.execute(
    { about: "ann-page" },
    context,
  );

  assertEquals(resources, [
    "shared",
    "shared-about-page",
    "shared-about-ann",
    "shared-about-ann-page",
  ]);
  assertEquals(files, [
    "shared-page",
    "shared-page-about-page",
    "shared-page-about-ann",
    "shared-page-about-ann-page",
  ]);
  assertEquals(new Set([...resources, ...files]).size, 8);
});
