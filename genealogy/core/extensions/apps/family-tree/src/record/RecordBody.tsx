import { ExternalLink, ScanText, TriangleAlert } from "lucide-react";
import { Button } from "@swamp-club/ui";
import type { Reading, RecordDetail, Scan } from "../data/stored.ts";
import type { Showing } from "../scan/ScanViewer.tsx";
import { sizeText } from "../scan/decode.ts";
import { Fold } from "../ui/Fold.tsx";
import { count, upper, words } from "../ui/text.ts";

/** What a record is, its scans, and every reading of it beside the others. */
export function RecordBody(
  { name, record, problem, onScan }: {
    name: string;
    record: RecordDetail | undefined;
    problem?: string | null;
    onScan: (showing: Showing) => void;
  },
) {
  if (!record?.citation) {
    return (
      <p className="text-sm text-muted-foreground">
        <code>{name}</code> has no citation on file.
      </p>
    );
  }
  const { citation: c, scans, readings, settlement, dispute, people } = record;
  const holds = [c.category, ...c.tags ?? []].filter((w) => w !== undefined);
  const where = [c.date, c.place, c.repository, c.locator].filter(Boolean);
  return (
    <div className="grid gap-2 text-sm">
      <div>
        <p className="font-semibold">
          {c.title}
          {c.url && /^https?:/.test(c.url) && (
            <a
              href={c.url}
              target="_blank"
              rel="noreferrer"
              className="ml-2 inline-flex items-center gap-1 font-normal text-primary underline underline-offset-4"
            >
              Source <ExternalLink aria-hidden className="size-3.5" />
            </a>
          )}
        </p>
        <p className="text-muted-foreground">
          {[upper(words(c.form)), ...where].join(", ")}
          {c.copyOf && <>. A copy of <code>{c.copyOf}</code></>}
        </p>
        {holds.length > 0 && (
          <p className="text-muted-foreground">
            {upper([...new Set(holds)].map(words).join(", "))}
          </p>
        )}
        {c.summary && <p>{c.summary}</p>}
        {c.note && <p>{c.note}</p>}
      </div>
      {(problem || dispute) && (
        <p className="flex items-start gap-1.5">
          <TriangleAlert
            aria-hidden
            className="mt-0.5 size-4 shrink-0 text-(--swamp-warning)"
          />
          <span>
            {problem && `This record ${problem} `}
            {dispute && `Disputed by ${dispute.by}: ${dispute.reason}`}
          </span>
        </p>
      )}
      {scans.length > 0
        ? (
          <ScanButtons record={name} title={c.title} scans={scans} onScan={onScan} />
        )
        : <p className="text-muted-foreground">No scan is stored.</p>}
      {(readings.length > 0 || settlement) && (
        <Fold
          title={settlement
            ? `Reading used, and ${count(readings.length, "separate reading")}`
            : count(readings.length, "reading")}
        >
          <div className="@container grid gap-3">
            {settlement && (
              <div className="grid gap-1">
                <p className="text-xs text-muted-foreground">
                  <b className="text-foreground">Reading used</b>, settled by
                  {" "}
                  {settlement.by}. How they differed: {settlement.differences}
                </p>
                <Transcription text={settlement.text} label="Reading used" />
              </div>
            )}
            <div className="grid gap-3 @xl:grid-cols-2">
              {readings.map((r) => <ReadingView key={r.reader} reading={r} />)}
            </div>
          </div>
        </Fold>
      )}
      {people.length > 0 && (
        <Fold title={`${count(people.length, "person", "people")} named in it`}>
          <ul className="grid gap-1">
            {people.map((p) => (
              <li key={p.id}>
                {p.name}{" "}
                <span className="text-muted-foreground">
                  {[p.role, p.details].filter(Boolean).join(", ")}
                </span>
              </li>
            ))}
          </ul>
        </Fold>
      )}
    </div>
  );
}

function scanLabel(scan: Scan, index: number, several: boolean): string {
  if (/\.mp3$/i.test(scan.data)) {
    return scan.copy ? "Recording, one part" : "Recording";
  }
  if (scan.copy) return "Working copy";
  return several ? `Scan ${index + 1}` : "Scan";
}

/** Each scan is fetched only when its button is pressed. */
export function ScanButtons(
  { record, title, scans, onScan }: Omit<Showing, "at"> & {
    onScan: (showing: Showing) => void;
  },
) {
  const several = scans.filter((s) => !s.copy).length > 1;
  return (
    <div className="flex flex-wrap gap-2">
      {scans.map((scan, at) => {
        const label = scanLabel(scan, at, several);
        return (
          <Button
            key={scan.data}
            variant="outline"
            size="sm"
            aria-label={`${label} of ${title}, ${sizeText(scan.bytes)}`}
            onClick={() => onScan({ record, title, scans, at })}
          >
            <ScanText aria-hidden />
            {label}
            <span className="font-normal text-muted-foreground">
              {sizeText(scan.bytes)}
            </span>
          </Button>
        );
      })}
    </div>
  );
}

function ReadingView({ reading: r }: { reading: Reading }) {
  return (
    <div className="grid content-start gap-1">
      <p className="text-xs text-muted-foreground">
        <b className="text-foreground">{r.reader}</b>
        {r.blind ? ", read separately" : ", had seen another reading"}
        {r.hard && ", found it hard"}
        {r.sealed === false &&
          ". It was told to look only at the scan, but could have looked elsewhere"}
      </p>
      <Transcription text={r.text} label={`Reading by ${r.reader}`} />
      {r.unclear && r.unclear.length > 0 && (
        <p className="text-xs">Unclear: {r.unclear.join("; ")}</p>
      )}
    </div>
  );
}

function Transcription({ text, label }: { text: string; label: string }) {
  return (
    <div
      role="region"
      aria-label={label}
      tabIndex={0}
      className="max-h-80 overflow-auto rounded-md border bg-background p-3 leading-relaxed whitespace-pre-wrap"
    >
      {text}
    </div>
  );
}
