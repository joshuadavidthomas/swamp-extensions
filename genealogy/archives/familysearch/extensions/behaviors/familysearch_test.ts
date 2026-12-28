import { assertEquals } from "jsr:@std/assert@1.0.15";
import {
  behavior as familysearch,
  DOWNLOAD_FILE_PATTERN,
} from "./familysearch.ts";

Deno.test("archives/familysearch matches current and timestamped FamilySearch download filenames", () => {
  for (
    const match of [
      "image.jpg",
      "image (1).jpg",
      "image (12).jpeg",
      "IMAGE (2).PNG",
      "image - 2026-01-02T030405.678.jpg",
      "004818752_00452.jpg",
    ]
  ) {
    assertEquals(DOWNLOAD_FILE_PATTERN.test(match), true, match);
  }
  for (
    const nonMatch of [
      "newspaper_1900_01_02_1.jpg",
      "photo.jpg",
      "image-other.jpg",
      "image (abc).jpg",
    ]
  ) {
    assertEquals(DOWNLOAD_FILE_PATTERN.test(nonMatch), false, nonMatch);
  }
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
