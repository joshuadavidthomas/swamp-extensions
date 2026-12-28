import {
  assertEquals,
  assertStringIncludes,
  assertThrows,
} from "jsr:@std/assert@1.0.15";
import type { JsonRecord } from "../../../../_shared/runtime.ts";
import { PDF, trying } from "../../../../_shared/test_http.ts";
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

type Data = JsonRecord;

const sample = (name: string) =>
  Deno.readTextFileSync(new URL(`./testdata/${name}.txt`, import.meta.url));
Deno.test("Virginia: chancery causes are searched, opened and saved from", async () => {
  await trying(
    (url, form) => {
      if (url.pathname.endsWith(".pdf")) {
        return { type: "application/pdf", body: PDF };
      }
      let fixture = "va-form";
      if (url.pathname.includes("case_images")) fixture = "va-images";
      else if (url.pathname.includes("case_detail")) fixture = "va-case";
      else if (form?.get("surname1") === "Nobody") fixture = "va-none";
      else if (form) fixture = "va-causes";
      return { body: sample(fixture) };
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
