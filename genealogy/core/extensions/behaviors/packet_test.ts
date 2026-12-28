import { assertEquals, assertStringIncludes } from "jsr:@std/assert@1.0.15";
import { buildFile } from "../../../_shared/file.ts";
import {
  mention,
  neverSearched,
  packet,
  uncited,
} from "../../../_shared/packet.ts";
import type { JsonRecord, StoredRecord } from "../../../_shared/runtime.ts";

type Spec = [string, JsonRecord];
const at = "2026-01-01T00:00:00Z";
const items = (owner: string, specs: Spec[], type = ""): StoredRecord[] =>
  specs.map(([specName, attributes], i) => ({
    modelType: type,
    name: `${specName}-${i}`,
    specName,
    modelName: owner,
    attributes,
  }));
const group = (...owners: StoredRecord[][]) =>
  new Map(owners.map((d) => [d[0].modelName, d]));
const claim = (name: string, object: string, evidence: Spec[] = []) =>
  items(name, [
    ["proposal", {
      statement: { kind: "mother", subject: "ann-low", object },
      by: "x",
      reason: "a will",
    }],
    ...evidence,
  ]);
const record = (name: string, title: string, rest: Spec[] = []) =>
  items(name, [["citation", { title, form: "image" }], ...rest]);

const file = buildFile(
  group(
    items("ann-low", [["profile", {
      name: "Ann Low (Carter) of Barren County",
      variants: ["Anne Lowe"],
      story: "Born 1801.",
    }], ["treeCheck", {
      site: "WikiTree",
      looked: "Low-12",
      result: "Says Ruth Carter",
      at,
    }]]),
    items("ruth-carter", [["profile", { name: "Ruth Carter" }]]),
    items("mary-carter", [["profile", { name: "Mary Carter" }]]),
  ),
  group(
    record("will", "Will of Abel Carter", [
      ["scanInfo", { file: "will.jpg", at: "" }],
      ["reading", {
        reader: "reader-1 (m)",
        text: "my wife Ruth",
        blind: true,
        sealed: false,
        unclear: ["Ruth. Could be: Rush"],
        at,
      }],
    ]),
    record("deed", "Deed book B", [["settlement", {
      by: "owner",
      differences: "none",
      text: "witness Anne Lowe and Ruth Carter her mother",
      at,
    }]]),
    record("stone", "Ruth Carter's gravestone"),
    record("tax", "Tax list of John Low"),
  ),
  group(
    claim("ruth", "ruth-carter", [["evidence", {
      record: "will",
      effect: "supports",
      direct: false,
      says: "names a wife",
      at,
    }]]),
    claim("mary", "mary-carter"),
  ),
  [],
);

Deno.test("a name is found in either order and old spellings, not by surname alone", () => {
  assertEquals(mention("Lowe, Anne, widow", ["Ann Low"]) !== null, true);
  assertEquals(mention("John Low and Ann Reed", ["Ann Low"]), null);
  assertEquals(mention("Ruth Carter", ["Ruth"]), null);
  assertEquals(mention("Nada, who had one", ["Nettie Hadow"]), null);
  assertEquals(
    mention("aunt Netty B. Hatto", ["Nettie Hadow"]) !== null,
    true,
  );
});

Deno.test("uncited records about both people come first", () => {
  const found = uncited(file, file.claims[0]);
  assertEquals(found.map((f) => f.record), ["deed", "stone"]);
});

Deno.test("a packet holds the readings, rivals and what was tried", () => {
  const search = (text: string): StoredRecord => ({
    modelType: "@josh/genealogy/fold3",
    modelName: "fold3",
    name: text,
    specName: "search",
    attributes: {
      fields: { text },
      url: "u",
      by: "x",
      at,
      status: "complete",
      total: 3,
      hits: [],
    },
  });
  const page = packet(file, "ruth", {
    questions: items("parents-of-ann", [
      ["question", { asks: "Who?", about: ["ann-low"], status: "open" }],
      ["lead", { what: "Old lead", outcome: "nothing there" }],
      ["lead", { what: "New lead", outcome: "", promise: "high" }],
    ]),
    searches: [search("Ann Low"), search("Peter Smith")],
    verdicts: [],
  }, new Map([["will", ["/tmp/will.jpg"]]]));
  for (
    const part of [
      "# Ruth Carter is the mother of Ann Low",
      "> my wife Ruth",
      "Could be: Rush",
      "told not to look elsewhere but able to",
      "/tmp/will.jpg",
      "**Rival.** `mary`",
      "Says Ruth Carter",
      "text Ann Low",
      "**Open, high**: New lead",
      "→ nothing there",
    ]
  ) assertStringIncludes(page, part);
  assertEquals(page.includes("Peter Smith"), false);
  assertEquals(page.indexOf("New lead") < page.indexOf("Old lead"), true);
});

Deno.test("failed and blocked searches never satisfy neverSearched()", () => {
  const searchWith = (status: string): StoredRecord => ({
    modelType: "@josh/genealogy/archives/fold3",
    modelName: "fold3",
    name: `search-${status}`,
    specName: "search",
    attributes: {
      fields: { text: "Ann Low" },
      url: "https://example.org",
      by: "x",
      at,
      status,
      total: 0,
      hits: [],
    },
  });
  for (const status of ["failed", "blocked", "not_saved"]) {
    assertEquals(
      neverSearched(file, file.claims[0], {
        searches: [searchWith(status)],
        verdicts: [],
      }),
      true,
      `status ${status} must not count as searched`,
    );
  }
  for (const status of ["complete", "partial"]) {
    assertEquals(
      neverSearched(file, file.claims[0], {
        searches: [searchWith(status)],
        verdicts: [],
      }),
      false,
      `status ${status} should count as searched`,
    );
  }
});

Deno.test("packet suppresses stale settlements after a newer page or dispute arrives", () => {
  const staleFile = buildFile(
    group(
      items("ann-low", [["profile", { name: "Ann Low" }]]),
      items("ruth-carter", [["profile", { name: "Ruth Carter" }]]),
    ),
    group(
      record("will", "Will of Abel Carter", [
        ["scanInfo", { file: "p1.jpg", at: "2026-01-01T00:00:00Z" }],
        ["settlement", {
          by: "owner",
          differences: "none",
          text: "OBSOLETE SETTLED TEXT",
          at: "2026-01-02T00:00:00Z",
        }],
        ["scanInfo", { file: "p2.jpg", at: "2026-01-03T00:00:00Z" }],
      ]),
    ),
    group(
      claim("ruth", "ruth-carter", [["evidence", {
        record: "will",
        effect: "supports",
        direct: false,
        says: "names a wife",
        at,
      }]]),
    ),
    [],
  );
  const page = packet(staleFile, "ruth", {
    questions: [],
    searches: [],
    verdicts: [],
  });
  assertEquals(page.includes("OBSOLETE SETTLED TEXT"), false);
});
