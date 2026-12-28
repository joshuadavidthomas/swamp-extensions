import {
  assertEquals,
  assertRejects,
  assertStringIncludes,
  assertThrows,
} from "jsr:@std/assert@1.0.15";
import { page } from "../../../../_shared/html.ts";
import { wire } from "../../../../_shared/http.ts";
import type { JsonRecord } from "../../../../_shared/runtime.ts";
import { JPG, trying } from "../../../../_shared/test_http.ts";
import {
  behavior as national,
  formFields,
  numidentFile,
  peopleOn,
  peopleUrl,
  personOn,
} from "./national_archives.ts";

type Data = JsonRecord;
const sample = (name: string) =>
  Deno.readTextFileSync(new URL(`./testdata/${name}.txt`, import.meta.url));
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
    ({ pathname }) => {
      let fixture = "aad-results";
      if (pathname.includes("fielded")) fixture = "aad-form";
      else if (pages++ % 2 === 0) fixture = "aad-wait";
      return { body: sample(fixture) };
    },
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
