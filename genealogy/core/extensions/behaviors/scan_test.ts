import { assertEquals } from "jsr:@std/assert@1.0.15";
import { isRecording, scanType } from "../../../_shared/scan.ts";

Deno.test("an MP3 is a recording, with or without a title in front", () => {
  for (const start of [[0x49, 0x44, 0x33, 4], [0xff, 0xfb, 0x90, 0x64]]) {
    const kind = scanType(new Uint8Array(start))!;
    assertEquals(kind.extension, "mp3");
    assertEquals(isRecording(kind.contentType), true);
  }
  const photo = scanType(new Uint8Array([0xff, 0xd8, 0xff, 0xe0]))!;
  assertEquals([photo.extension, isRecording(photo.contentType)], [
    "jpg",
    false,
  ]);
});
