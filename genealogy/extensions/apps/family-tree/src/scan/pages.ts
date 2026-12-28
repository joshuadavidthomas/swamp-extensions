import { fromBase64, jp2AsPdf, kindOf } from "./decode.ts";

/** A scan ready to look at. Pages are drawn one at a time, when asked for. */
export type Opened =
  | { kind: "picture"; src: string }
  | { kind: "sound"; src: string }
  | {
    kind: "pages";
    count: number;
    draw: (page: number, canvas: HTMLCanvasElement) => Promise<void>;
    close: () => void;
  };

/** Phones give up on a canvas much larger than this. */
const MOST_PIXELS = 14_000_000;
const SHARPEST = 4;

export async function openScan(base64: string): Promise<Opened> {
  // Enough of the file to see what it is.
  const kind = kindOf(fromBase64(base64.slice(0, 64)));
  if (kind === "picture") {
    const type = base64.startsWith("iVBOR") ? "image/png" : "image/jpeg";
    // The frame's rules allow data: pictures and not blob: ones.
    return { kind: "picture", src: `data:${type};base64,${base64}` };
  }
  if (kind === "sound") {
    return { kind, src: `data:audio/mpeg;base64,${base64}` };
  }
  if (kind === "unknown") {
    throw new Error("This file isn't a picture, a PDF or a recording.");
  }
  const bytes = fromBase64(base64);
  if (kind === "tiff") return await openTiff(bytes);
  return await openPdf(kind === "jp2" ? jp2AsPdf(bytes) : bytes);
}

async function openPdf(data: Uint8Array): Promise<Opened> {
  const [pdf] = await Promise.all([
    import("pdfjs-dist/legacy/build/pdf.mjs"),
    // An app's frame can't start workers, so its work is done here instead.
    import("pdfjs-dist/legacy/build/pdf.worker.mjs"),
  ]);
  const task = pdf.getDocument({
    data,
    useWasm: false,
    useWorkerFetch: false,
    wasmUrl: new URL("./pdf/", document.baseURI).href,
    verbosity: pdf.VerbosityLevel.ERRORS,
  });
  const file = await task.promise;
  let drawing: { cancel: () => void } | null = null;
  return {
    kind: "pages",
    count: file.numPages,
    draw: async (number, canvas) => {
      drawing?.cancel();
      const page = await file.getPage(number);
      const plain = page.getViewport({ scale: 1 });
      const scale = Math.min(
        SHARPEST,
        Math.sqrt(MOST_PIXELS / (plain.width * plain.height)),
      );
      const viewport = page.getViewport({ scale });
      canvas.width = Math.floor(viewport.width);
      canvas.height = Math.floor(viewport.height);
      const render = page.render({ canvas, viewport });
      drawing = render;
      await render.promise;
      page.cleanup();
    },
    close: () => {
      drawing?.cancel();
      void task.destroy();
    },
  };
}

const TIFF_IMAGE_WIDTH = "t256";
const TIFF_IMAGE_LENGTH = "t257";

async function openTiff(bytes: Uint8Array<ArrayBuffer>): Promise<Opened> {
  const { default: tiff } = await import("utif2");
  const pages = tiff.decode(bytes.buffer).filter((p) =>
    p[TIFF_IMAGE_WIDTH] && p[TIFF_IMAGE_LENGTH]
  );
  if (pages.length === 0) throw new Error("This TIFF has no pictures in it.");
  return {
    kind: "pages",
    count: pages.length,
    draw: async (number, canvas) => {
      const page = pages[number - 1];
      tiff.decodeImage(bytes.buffer, page);
      const pixels = new ImageData(
        new Uint8ClampedArray(tiff.toRGBA8(page)),
        page.width,
        page.height,
      );
      const shrink = Math.min(
        1,
        Math.sqrt(MOST_PIXELS / (page.width * page.height)),
      );
      canvas.width = Math.floor(page.width * shrink);
      canvas.height = Math.floor(page.height * shrink);
      const picture = await createImageBitmap(pixels, {
        resizeWidth: canvas.width,
        resizeHeight: canvas.height,
        resizeQuality: "high",
      });
      canvas.getContext("2d")!.drawImage(picture, 0, 0);
      picture.close();
    },
    close: () => {},
  };
}
