/** A file grows by a third on the way, and a phone has to hold all of it. */
export const LARGEST_SCAN = 128 * 1024 * 1024;

export type ScanKind = "picture" | "pdf" | "jp2" | "tiff" | "sound" | "unknown";

const starts = (bytes: Uint8Array, ...want: number[]) =>
  want.every((b, i) => bytes[i] === b);

/** Goes by the first bytes: file names and stored types can be wrong. */
export function kindOf(bytes: Uint8Array): ScanKind {
  if (starts(bytes, 0xff, 0xd8, 0xff) || starts(bytes, 0x89, 0x50, 0x4e, 0x47)) {
    return "picture";
  }
  if (starts(bytes, 0x25, 0x50, 0x44, 0x46)) return "pdf";
  if (
    starts(bytes, 0, 0, 0, 0x0c, 0x6a, 0x50, 0x20, 0x20) ||
    starts(bytes, 0xff, 0x4f, 0xff, 0x51)
  ) return "jp2";
  if (
    starts(bytes, 0x49, 0x49, 0x2a, 0) || starts(bytes, 0x4d, 0x4d, 0, 0x2a)
  ) return "tiff";
  if (
    starts(bytes, 0x49, 0x44, 0x33) ||
    bytes[0] === 0xff && [0xfb, 0xfa, 0xf3, 0xf2].includes(bytes[1])
  ) return "sound";
  return "unknown";
}

export function fromBase64(text: string): Uint8Array<ArrayBuffer> {
  const binary = atob(text);
  const bytes = new Uint8Array(binary.length);
  for (let i = 0; i < binary.length; i++) bytes[i] = binary.charCodeAt(i);
  return bytes;
}

// Byte offsets from the JPEG 2000 SOC+SIZ marker (FF 4F FF 51) to 32-bit SIZ fields.
const XSIZ_OFFSET = 8;
const YSIZ_OFFSET = 12;
const XOSIZ_OFFSET = 16;
const YOSIZ_OFFSET = 20;

/** Width and height from a JPEG 2000 file's SIZ marker. */
export function jp2Size(
  bytes: Uint8Array,
): { width: number; height: number } | null {
  const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  // The marker comes first in the image itself, after a few small boxes.
  const end = Math.min(bytes.length - 24, 100_000);
  for (let i = 0; i < end; i++) {
    if (!starts(bytes.subarray(i, i + 4), 0xff, 0x4f, 0xff, 0x51)) continue;
    const width = view.getUint32(i + XSIZ_OFFSET) - view.getUint32(i + XOSIZ_OFFSET);
    const height = view.getUint32(i + YSIZ_OFFSET) - view.getUint32(i + YOSIZ_OFFSET);
    return width > 0 && height > 0 ? { width, height } : null;
  }
  return null;
}

/**
 * No browser but Safari shows JPEG 2000. The PDF reader can, so hand it over as
 * a PDF of one page.
 */
export function jp2AsPdf(jp2: Uint8Array): Uint8Array<ArrayBuffer> {
  const size = jp2Size(jp2);
  if (!size) throw new Error("This JPEG 2000 file has no size in it.");
  const { width, height } = size;
  const encoder = new TextEncoder();
  const draw = `q ${width} 0 0 ${height} 0 0 cm /I Do Q`;
  const stream = (dictionary: string, content: Uint8Array) => [
    encoder.encode(`<<${dictionary}/Length ${content.length}>>stream\n`),
    content,
    encoder.encode("\nendstream"),
  ];
  const objects = [
    [encoder.encode("<</Type/Catalog/Pages 2 0 R>>")],
    [encoder.encode("<</Type/Pages/Kids[3 0 R]/Count 1>>")],
    [encoder.encode(
      `<</Type/Page/Parent 2 0 R/MediaBox[0 0 ${width} ${height}]/Resources<</XObject<</I 5 0 R>>>>/Contents 4 0 R>>`,
    )],
    stream("", encoder.encode(draw)),
    stream(
      `/Type/XObject/Subtype/Image/Width ${width}/Height ${height}/Filter/JPXDecode`,
      jp2,
    ),
  ];
  const parts: Uint8Array[] = [encoder.encode("%PDF-1.5\n")];
  let length = parts[0].length;
  const put = (part: Uint8Array) => {
    parts.push(part);
    length += part.length;
  };
  const offsets = objects.map((object, i) => {
    const offset = length;
    put(encoder.encode(`${i + 1} 0 obj\n`));
    object.forEach(put);
    put(encoder.encode("\nendobj\n"));
    return offset;
  });
  const table = length;
  put(encoder.encode(
    `xref\n0 ${objects.length + 1}\n0000000000 65535 f \n${
      offsets.map((o) => `${String(o).padStart(10, "0")} 00000 n \n`).join("")
    }trailer\n<</Size ${
      objects.length + 1
    }/Root 1 0 R>>\nstartxref\n${table}\n%%EOF`,
  ));
  const file = new Uint8Array(length);
  let at = 0;
  for (const part of parts) {
    file.set(part, at);
    at += part.length;
  }
  return file;
}

export function sizeText(bytes: number): string {
  if (bytes < 1024 * 1024) return `${Math.max(1, Math.round(bytes / 1024))} KB`;
  return `${(bytes / 1024 / 1024).toFixed(bytes < 10 * 1024 * 1024 ? 1 : 0)} MB`;
}
