import { assertEquals } from "jsr:@std/assert@1.0.15";
import { DRIVERS } from "../../../../_shared/browse.ts";
import type { JsonRecord } from "../../../../_shared/runtime.ts";
import { mockContext } from "../../../../_shared/test_http.ts";
import {
  behavior as familysearch,
  downloadScript,
  recordScript,
} from "./familysearch.ts";

Deno.test("archives/familysearch open_record validates 1:1: ARKs, saves imageArk/restricted, and deduplicates", async () => {
  assertEquals("by" in familysearch.methods.open_record.arguments.shape, true);
  assertEquals(
    familysearch.methods.open_record.arguments.safeParse({
      ark: "1:1:MHDL-54V",
      by: "tester",
    }).success,
    true,
  );
  assertEquals(
    familysearch.methods.open_record.arguments.safeParse({
      ark: "3:1:3Q9M-CS4K-1234",
      by: "tester",
    }).success,
    false,
  );
  const script = recordScript(
    "https://www.familysearch.org/ark:/61903/1:1:MHDL-54V?lang=en",
  );
  assertEquals(script.includes("3:1:[A-Z0-9-]+"), true);
  assertEquals(script.includes("contract restrictions"), true);

  type FakeRecordResult = {
    title: string;
    text: string;
    imageArk: string | null;
    restricted: string | null;
  };
  const prevDriver = Deno.env.get("GENEALOGY_BROWSER_DRIVER");
  Deno.env.set("GENEALOGY_BROWSER_DRIVER", "fake");
  let calls = 0;
  let fakeFound: FakeRecordResult = {
    title: "Mary Ann Owens, United States Census, 1860",
    text:
      "Household: William Owens 45, Mary Ann Owens 12, NARA M653 Roll 12 Page 44",
    imageArk: "3:1:33SQ-GYBJ-9ABC",
    restricted: null,
  };
  DRIVERS.fake = {
    downloadsFolder: () => "",
    isOffline: () => false,
    run: () => {
      calls++;
      return Promise.resolve(fakeFound);
    },
  };
  try {
    const stored = new Map<string, JsonRecord>();
    const ctx = mockContext({
      definition: { name: "familysearch" },
      readResource: (name) => Promise.resolve(stored.get(name) ?? null),
      writeResource: (_spec, name, data) => {
        stored.set(name, data);
        return Promise.resolve({ name });
      },
    });
    const parsed = familysearch.methods.open_record.arguments.parse({
      ark: "1:1:MHDL-54V",
      by: "investigator",
    });
    const first = await familysearch.methods.open_record.execute(parsed, ctx);
    assertEquals(calls, 1);
    assertEquals(
      first.dataHandles.some((h) => h.name === "record-1-1-mhdl-54v"),
      true,
    );
    const saved = familysearch.resources.record.schema.parse(
      stored.get("record-1-1-mhdl-54v"),
    );
    assertEquals(saved.imageArk, "3:1:33SQ-GYBJ-9ABC");
    assertEquals(saved.restricted, null);

    // Cached repeat skips browse unless again: true.
    const repeat = await familysearch.methods.open_record.execute(parsed, ctx);
    assertEquals(calls, 1);
    assertEquals(repeat.dataHandles, []);

    // again: true re-fetches and saves restriction notice when present.
    fakeFound = {
      title: "Restricted Death Certificate",
      text:
        "Image Unavailable. This image is only available at a FamilySearch affiliate library.",
      imageArk: null,
      restricted:
        "This image is only available at a FamilySearch affiliate library",
    };
    await familysearch.methods.open_record.execute(
      { ...parsed, again: true },
      ctx,
    );
    assertEquals(calls, 2);
    const updated = familysearch.resources.record.schema.parse(
      stored.get("record-1-1-mhdl-54v"),
    );
    assertEquals(updated.imageArk, null);
    assertEquals(
      updated.restricted,
      "This image is only available at a FamilySearch affiliate library",
    );
  } finally {
    delete DRIVERS.fake;
    if (prevDriver === undefined) Deno.env.delete("GENEALOGY_BROWSER_DRIVER");
    else Deno.env.set("GENEALOGY_BROWSER_DRIVER", prevDriver);
  }
});

Deno.test("archives/familysearch downloadScript checks disabled download button before clicking", () => {
  const script = downloadScript(
    "https://www.familysearch.org/ark:/61903/3:1:3Q9M-CSZX-RLT7?view=fullText&lang=en",
  );
  const disabledIdx = script.indexOf('btn.matches(":disabled")');
  const clickIdx = script.indexOf(
    'page.locator("button[data-testid=full-text-download]").first().click()',
  );
  assertEquals(disabledIdx > 0, true);
  assertEquals(clickIdx > disabledIdx, true);
  assertEquals(script.includes("locked: disabled"), true);
});

Deno.test("archives/familysearch declares its slash-scoped type and validates record search args", () => {
  assertEquals(familysearch.type, "@josh/genealogy/archives/familysearch");
  assertEquals(
    familysearch.methods.search_records.arguments.safeParse({
      surname: "Example",
      by: "tester",
    }).success,
    true,
  );
  assertEquals(
    familysearch.methods.search_records.arguments.safeParse({
      by: "tester",
    }).success,
    false,
  );
  assertEquals(
    familysearch.methods.download.arguments.safeParse({
      id: "3:1:3Q9M-CS4K-1234",
      by: "tester",
    }).success,
    true,
  );
  assertEquals("by" in familysearch.methods.open_page.arguments.shape, true);
  assertEquals(
    familysearch.methods.open_page.arguments.safeParse({
      ark: "3:1:3Q9M-CS4K-1234",
      by: "tester",
    }).success,
    true,
  );
  assertEquals(
    familysearch.methods.open_page.arguments.safeParse({
      ark: "3:1:3Q9M-CS4K-1234",
    }).success,
    true,
  );
  assertEquals("by" in familysearch.methods.open_image.arguments.shape, true);
  assertEquals(
    familysearch.methods.open_image.arguments.safeParse({
      ark: "3:1:3Q9M-CS4K-1234",
      image: 42,
      by: "tester",
    }).success,
    true,
  );
  assertEquals(
    familysearch.methods.open_image.arguments.safeParse({
      ark: "3:1:3Q9M-CS4K-1234",
      image: 42,
    }).success,
    true,
  );
});
