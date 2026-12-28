import { useEffect, useMemo, useState } from "react";
import { Archive } from "lucide-react";
import { useAppLink } from "@swamp-club/app-sdk/react";
import { Button, Skeleton } from "@swamp-club/ui";
import { ScanButtons } from "../record/RecordBody.tsx";
import type { LinkTo } from "../routes.ts";
import type { Showing } from "../scan/ScanViewer.tsx";
import { Fold } from "../ui/Fold.tsx";
import { type FiledRecord, onFileFor } from "./list.ts";
import { aboutText, howKnown } from "./parts.tsx";
import type { RecordList } from "./useRecordList.ts";

const AT_ONCE = 20;
type Props = {
  person: string;
  records: RecordList;
  linkTo: LinkTo;
  onScan: (showing: Showing) => void;
};

/**
 * Records that may be about someone and that nothing rests on. Kept apart from
 * the evidence, closed, and drawn so that nobody takes one for the other.
 */
export function OnFile(props: Props) {
  const { list } = props.records;
  const n = useMemo(
    () => list && onFileFor(list, props.person).length,
    [list, props.person],
  );
  return (
    <section className="my-4 rounded-md border border-dashed bg-muted/50 px-3 py-1 text-sm">
      <Fold
        title={
          <span className="flex items-center gap-1.5">
            <Archive aria-hidden className="size-4 shrink-0" />
            <span>
              On file, not used as evidence yet
              {n !== null && ` (${n})`}
            </span>
          </span>
        }
      >
        <Records {...props} />
      </Fold>
    </section>
  );
}

function Records({ person, records, linkTo, onScan }: Props) {
  const { list, error, retry, want } = records;
  useEffect(() => want(), [want]);
  const [most, setMost] = useState(AT_ONCE);
  const found = useMemo(() => onFileFor(list ?? [], person), [list, person]);
  if (error && !list) {
    return (
      <p role="alert" className="text-destructive">
        {error}{" "}
        <Button variant="outline" size="sm" onClick={retry}>Try again</Button>
      </p>
    );
  }
  if (!list) return <Skeleton className="h-24" />;
  if (found.length === 0) {
    return <p className="text-muted-foreground">Nothing else is on file.</p>;
  }
  return (
    <div className="grid gap-3">
      <p>
        These may be about somebody else. Nobody has checked them for this
        person, and nothing in the tree rests on them.
      </p>
      <ul className="grid gap-3">
        {found.slice(0, most).map((r) => (
          <Item key={r.record} record={r} linkTo={linkTo} onScan={onScan} />
        ))}
      </ul>
      {found.length > most && (
        <Button
          variant="outline"
          size="sm"
          onClick={() => setMost(most + AT_ONCE)}
        >
          Show more ({found.length - most} left)
        </Button>
      )}
    </div>
  );
}

function Item(
  { record: r, linkTo, onScan }: {
    record: FiledRecord;
    linkTo: LinkTo;
    onScan: (showing: Showing) => void;
  },
) {
  const link = useAppLink(linkTo({ page: "records", record: r.record }));
  return (
    <li className="grid gap-1.5 border-t border-dashed pt-3 wrap-anywhere">
      <a
        {...link}
        className="cursor-pointer text-primary underline underline-offset-4"
      >
        {r.title}
      </a>
      <span className="text-xs text-muted-foreground">
        {aboutText(r)}. {howKnown(r)}.
      </span>
      {r.note && (
        <span className="line-clamp-3 text-xs text-muted-foreground">
          {r.note}
        </span>
      )}
      {r.scans.length > 0 && (
        <ScanButtons
          record={r.record}
          title={r.title}
          scans={r.scans}
          onScan={onScan}
        />
      )}
    </li>
  );
}
