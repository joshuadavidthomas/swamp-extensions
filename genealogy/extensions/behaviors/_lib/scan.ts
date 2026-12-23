const starts = (bytes: Uint8Array, ...want: number[]) =>
  want.every((b, i) => bytes[i] === b);

const KINDS: [string, string, number[][]][] = [
  ["jpg", "image/jpeg", [[0xff, 0xd8, 0xff]]],
  ["png", "image/png", [[0x89, 0x50, 0x4e, 0x47]]],
  ["pdf", "application/pdf", [[0x25, 0x50, 0x44, 0x46]]],
  ["tif", "image/tiff", [
    [0x49, 0x49, 0x2a, 0x00],
    [0x4d, 0x4d, 0x00, 0x2a],
  ]],
  ["jp2", "image/jp2", [
    [0x00, 0x00, 0x00, 0x0c, 0x6a, 0x50, 0x20, 0x20],
    [0xff, 0x4f, 0xff, 0x51],
  ]],
];

/**
 * What a file is, going by its first bytes. A web page or an error message saved
 * under a picture's name is null.
 */
export function scanType(
  bytes: Uint8Array,
): { extension: string; contentType: string } | null {
  const kind = KINDS.find(([, , signatures]) =>
    signatures.some((s) => starts(bytes, ...s))
  );
  return kind ? { extension: kind[0], contentType: kind[1] } : null;
}
