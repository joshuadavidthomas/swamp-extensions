import { useCallback, useEffect, useLayoutEffect, useRef, useState } from "react";
import { z } from "zod";
import { select } from "d3-selection";
import { zoom, zoomIdentity, type ZoomTransform } from "d3-zoom";
import {
  ChevronLeft,
  ChevronRight,
  Download,
  Maximize,
  Minus,
  Plus,
} from "lucide-react";
import type { DataQueryReply } from "@swamp-club/app-sdk";
import { useSaveFile, useSwamp } from "@swamp-club/app-sdk/react";
import {
  Button,
  Dialog,
  DialogContent,
  DialogDescription,
  DialogTitle,
  Spinner,
} from "@swamp-club/ui";
import { scanQuery } from "../data/queries.ts";
import type { Scan } from "../data/stored.ts";
import { fromBase64, LARGEST_SCAN, sizeText } from "./decode.ts";
import { type Opened, openScan } from "./pages.ts";

export type Showing = { record: string; title: string; scans: Scan[]; at: number };

/** The most the dashboard hands over as a download. */
const LARGEST_DOWNLOAD = 32 * 1024 * 1024;
const fileName = (scan: Scan) => scan.data.replace(/^(working-)?scan-/, "");
const ScanRowSchema = z.object({
  content: z.string(),
  contentEncoding: z.literal("base64"),
});

export function ScanViewer(
  { showing, onClose, onMove }: {
    showing: Showing | null;
    onClose: () => void;
    onMove: (at: number) => void;
  },
) {
  return (
    <Dialog open={showing !== null} onOpenChange={(open) => !open && onClose()}>
      {showing && (
        <DialogContent className="flex h-dvh max-h-dvh w-screen max-w-none flex-col gap-0 rounded-none border-0 p-0 sm:max-w-none">
          <Viewer
            key={`${showing.record} ${showing.at}`}
            {...showing}
            onMove={onMove}
          />
        </DialogContent>
      )}
    </Dialog>
  );
}

function Viewer(
  { record, title, scans, at, onMove }: Showing & {
    onMove: (at: number) => void;
  },
) {
  const scan = scans[at];
  const { client } = useSwamp();
  const { supported, save, error: notSaved } = useSaveFile();
  const [opened, setOpened] = useState<Opened | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [content, setContent] = useState<string | null>(null);
  const [page, setPage] = useState(1);
  const [drawn, setDrawn] = useState(false);

  useEffect(() => {
    let current = true;
    let open: Opened | null = null;
    (async () => {
      if (scan.bytes > LARGEST_SCAN) {
        throw new Error(
          `This scan is ${
            sizeText(scan.bytes)
          }, more than this page can open. It's in the record "${record}".`,
        );
      }
      const { data } = await client.request<DataQueryReply>("data.query", {
        predicate: scanQuery(record, scan.data),
        select: '{"content": content, "contentEncoding": contentEncoding}',
      });
      const row = data.projected?.shape === "map"
        ? data.projected.rows[0]
        : undefined;
      const parsed = ScanRowSchema.safeParse(row);
      if (!parsed.success) {
        throw new Error("Swamp has no file for this scan.");
      }
      open = await openScan(parsed.data.content);
      if (!current) {
        if (open.kind === "pages") open.close();
        return;
      }
      setContent(parsed.data.content);
      setOpened(open);
    })().catch((reason) => {
      if (current) {
        setError(reason instanceof Error ? reason.message : String(reason));
      }
    });
    return () => {
      current = false;
      if (open?.kind === "pages") open.close();
    };
  }, [client, record, scan]);

  const pages = opened?.kind === "pages" ? opened.count : 1;
  // Only kinds the dashboard hands over.
  const canSave = supported && content !== null &&
    scan.bytes <= LARGEST_DOWNLOAD && /\.(pdf|png|jpe?g)$/i.test(scan.data);
  return (
    <>
      <header className="flex flex-wrap items-center gap-x-3 gap-y-1 border-b py-2 pr-14 pl-4">
        <div className="min-w-0 flex-1">
          <DialogTitle className="truncate text-sm font-semibold">
            {title}
          </DialogTitle>
          <DialogDescription className="truncate text-xs">
            {fileName(scan)}, {sizeText(scan.bytes)}
            {scan.copy && `. Working copy: ${scan.made || "changed"}`}
          </DialogDescription>
        </div>
        {scans.length > 1 && (
          <Steps
            what="Scan"
            at={at + 1}
            of={scans.length}
            onStep={(n) => onMove(n - 1)}
          />
        )}
        {pages > 1 && (
          <Steps
            what="Page"
            at={page}
            of={pages}
            onStep={(n) => {
              setDrawn(false);
              setPage(n);
            }}
          />
        )}
        {canSave && (
          <Button
            variant="outline"
            size="sm"
            onClick={() =>
              void save({ name: fileName(scan), data: fromBase64(content) })}
          >
            <Download aria-hidden />
            <span className="sr-only sm:not-sr-only">Download</span>
          </Button>
        )}
      </header>
      {notSaved && (
        <p role="alert" className="border-b px-4 py-2 text-sm text-destructive">
          {notSaved.message}
        </p>
      )}
      <div className="relative min-h-0 flex-1 bg-muted">
        {error
          ? (
            <p role="alert" className="mx-auto max-w-prose p-8 text-sm">
              {error}
            </p>
          )
          : (
            <>
              {opened?.kind === "sound" && (
                <div className="absolute inset-0 flex items-center justify-center p-6">
                  <audio
                    controls
                    src={opened.src}
                    aria-label={title}
                    className="w-full max-w-xl"
                    onError={() =>
                      setError("This browser can't play this recording.")}
                  />
                </div>
              )}
              {(!opened || opened.kind !== "sound" && !drawn) && (
                <p className="pointer-events-none absolute inset-0 z-10 flex items-center justify-center gap-2 text-sm">
                  <Spinner />
                  {opened ? "Drawing the page…" : "Fetching the file…"}
                </p>
              )}
              {opened && opened.kind !== "sound" && (
                <Sheet
                  opened={opened}
                  page={page}
                  label={`${title}, page ${page}`}
                  onDrawn={setDrawn}
                  onError={setError}
                />
              )}
            </>
          )}
      </div>
    </>
  );
}

function Steps(
  { what, at, of, onStep }: {
    what: string;
    at: number;
    of: number;
    onStep: (n: number) => void;
  },
) {
  return (
    <div className="flex items-center gap-1 text-xs tabular-nums">
      <Button
        variant="ghost"
        size="icon-sm"
        aria-label={`${what} before`}
        disabled={at <= 1}
        onClick={() => onStep(at - 1)}
      >
        <ChevronLeft />
      </Button>
      {what} {at} of {of}
      <Button
        variant="ghost"
        size="icon-sm"
        aria-label={`Next ${what.toLowerCase()}`}
        disabled={at >= of}
        onClick={() => onStep(at + 1)}
      >
        <ChevronRight />
      </Button>
    </div>
  );
}

/** One picture or page, to drag about and look at closely. */
function Sheet(
  { opened, page, label, onDrawn, onError }: {
    opened: Exclude<Opened, { kind: "sound" }>;
    page: number;
    label: string;
    onDrawn: (drawn: boolean) => void;
    onError: (error: string) => void;
  },
) {
  const box = useRef<HTMLDivElement>(null);
  const canvas = useRef<HTMLCanvasElement>(null);
  const picture = useRef<HTMLImageElement>(null);
  const behavior = useRef(zoom<HTMLDivElement, unknown>());
  const [size, setSize] = useState<{ width: number; height: number } | null>(
    null,
  );
  const [t, setT] = useState<ZoomTransform>(zoomIdentity);

  const fit = useCallback((width: number, height: number) => {
    const element = box.current!;
    const { clientWidth: w, clientHeight: h } = element;
    const k = Math.min(w / width, h / height) * 0.97;
    behavior.current.scaleExtent([k * 0.8, Math.max(k * 12, 3)]);
    select(element).call(
      behavior.current.transform,
      zoomIdentity.translate((w - width * k) / 2, (h - height * k) / 2).scale(k),
    );
  }, []);
  const ready = useCallback((width: number, height: number) => {
    setSize({ width, height });
    fit(width, height);
    onDrawn(true);
  }, [fit, onDrawn]);

  // Before the picture loads, which can be at once.
  useLayoutEffect(() => {
    const node = select(box.current!);
    node.call(behavior.current.on("zoom", (e) => setT(e.transform)));
    return () => void node.on(".zoom", null);
  }, []);
  useEffect(() => {
    if (opened.kind !== "pages") return;
    let current = true;
    const element = canvas.current!;
    opened.draw(page, element).then(() => {
      if (current) ready(element.width, element.height);
    }).catch((reason) => {
      if (current && reason?.name !== "RenderingCancelledException") {
        onError(reason instanceof Error ? reason.message : String(reason));
      }
    });
    return () => {
      current = false;
    };
  }, [opened, page, ready, onError]);

  const zoomBy = (factor: number) =>
    select(box.current!).call(behavior.current.scaleBy, factor);
  const style = {
    transform: `translate(${t.x}px, ${t.y}px) scale(${t.k})`,
    visibility: size ? "visible" : "hidden",
  } as const;
  return (
    <>
      <div
        ref={box}
        className="absolute inset-0 cursor-grab touch-none overflow-hidden active:cursor-grabbing"
      >
        {opened.kind === "picture"
          ? (
            <img
              ref={picture}
              src={opened.src}
              alt={label}
              draggable={false}
              className="absolute top-0 left-0 max-w-none origin-top-left select-none"
              style={{ ...style, width: size?.width, height: size?.height }}
              onLoad={(e) =>
                ready(
                  e.currentTarget.naturalWidth,
                  e.currentTarget.naturalHeight,
                )}
              onError={() => onError("This browser can't show this picture.")}
            />
          )
          : (
            <canvas
              ref={canvas}
              role="img"
              aria-label={label}
              className="absolute top-0 left-0 origin-top-left"
              style={style}
            />
          )}
      </div>
      <div className="absolute bottom-3 left-3 flex flex-col gap-1 rounded-md border bg-popover p-1 shadow-sm">
        <Button variant="ghost" size="icon" aria-label="Zoom in" onClick={() => zoomBy(1.5)}>
          <Plus />
        </Button>
        <Button variant="ghost" size="icon" aria-label="Zoom out" onClick={() => zoomBy(1 / 1.5)}>
          <Minus />
        </Button>
        <Button
          variant="ghost"
          size="icon"
          aria-label="Fit the page"
          disabled={!size}
          onClick={() => size && fit(size.width, size.height)}
        >
          <Maximize />
        </Button>
      </div>
    </>
  );
}
