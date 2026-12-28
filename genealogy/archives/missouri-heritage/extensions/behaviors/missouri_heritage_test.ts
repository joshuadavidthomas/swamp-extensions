import {
  assertEquals,
  assertStringIncludes,
  assertThrows,
} from "jsr:@std/assert@1.0.15";
import { wire } from "../../../../_shared/http.ts";
import type { JsonRecord } from "../../../../_shared/runtime.ts";
import { trying } from "../../../../_shared/test_http.ts";
import {
  behavior as missouri,
  landPictures,
  recordOn,
  resultsOn,
} from "./missouri_heritage.ts";

type Data = JsonRecord;

const sample = (name: string) =>
  Deno.readTextFileSync(new URL(`./testdata/${name}.txt`, import.meta.url));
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
