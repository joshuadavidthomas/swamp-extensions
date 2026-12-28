import { useEffect, useMemo, useState } from "react";
import { ChevronRight, Search, X } from "lucide-react";
import { useAppLink } from "@swamp-club/app-sdk/react";
import {
  Button,
  cn,
  Empty,
  EmptyDescription,
  EmptyHeader,
  EmptyTitle,
  InputGroup,
  InputGroupAddon,
  InputGroupButton,
  InputGroupInput,
  NativeSelect,
  NativeSelectOption,
  Skeleton,
} from "@swamp-club/ui";
import type { LinkTo } from "../routes.ts";
import { type Family, nameOf } from "../tree/pedigree.ts";
import { count } from "../ui/text.ts";
import {
  type FiledRecord,
  findRecords,
  sitesIn,
  type Sought,
  type Status,
  STATUSES,
} from "./list.ts";
import { aboutText, howKnown, RecordMarks } from "./parts.tsx";
import type { RecordList } from "./useRecordList.ts";

export const EVERYTHING: Sought = { text: "", status: "", site: "" };
/** Rows drawn at first, and added each time more are asked for. */
const AT_ONCE = 50;

/** Everything saved, whether or not anything rests on it yet. */
export function RecordsPage(
  { records, family, linkTo, open, sought, setSought }: {
    records: RecordList;
    family: Family;
    linkTo: LinkTo;
    /** The record showing beside the list. */
    open: string | null;
    sought: Sought;
    setSought: (sought: Sought) => void;
  },
) {
  const { list, error, retry, want } = records;
  useEffect(() => want(), [want]);
  const [most, setMost] = useState(AT_ONCE);
  const change = (now: Partial<Sought>) => {
    setSought({ ...sought, ...now });
    setMost(AT_ONCE);
  };
  const found = useMemo(
    () => findRecords(list ?? [], sought, (id) => nameOf(family, id)),
    [list, sought, family],
  );
  const sites = useMemo(() => sitesIn(list ?? []), [list]);
  const narrowed = sought.text.trim() || sought.status || sought.site;
  return (
    <div className="size-full overflow-auto">
      <div className="mx-auto grid max-w-3xl gap-3 p-3 pb-10 sm:p-6">
        <h1 className="text-xl font-bold">Records</h1>
        <div className="flex flex-wrap gap-2">
          <InputGroup className="basis-full bg-card sm:flex-1 sm:basis-64">
            <InputGroupAddon>
              <Search aria-hidden />
            </InputGroupAddon>
            <InputGroupInput
              aria-label="Find a record"
              autoComplete="off"
              placeholder="Find a title, person, note or ID"
              value={sought.text}
              onChange={(e: React.ChangeEvent<HTMLInputElement>) =>
                change({ text: e.target.value })}
            />
            {sought.text && (
              <InputGroupAddon align="inline-end">
                <InputGroupButton
                  size="icon-xs"
                  aria-label="Clear the search"
                  onClick={() => change({ text: "" })}
                >
                  <X />
                </InputGroupButton>
              </InputGroupAddon>
            )}
          </InputGroup>
          <NativeSelect
            aria-label="Status"
            value={sought.status}
            onChange={(e: React.ChangeEvent<HTMLSelectElement>) =>
              change({ status: e.target.value as Status })}
          >
            {STATUSES.map(([value, label]) => (
              <NativeSelectOption key={value} value={value}>
                {label}
              </NativeSelectOption>
            ))}
          </NativeSelect>
          <NativeSelect
            aria-label="Site"
            value={sought.site}
            onChange={(e: React.ChangeEvent<HTMLSelectElement>) =>
              change({ site: e.target.value })}
          >
            <NativeSelectOption value="">Every site</NativeSelectOption>
            {sites.map(([site, n]) => (
              <NativeSelectOption key={site} value={site}>
                {site} ({n})
              </NativeSelectOption>
            ))}
          </NativeSelect>
        </div>
        {error && (
          <p role="alert" className="text-sm text-destructive">
            {error}{" "}
            <Button variant="outline" size="sm" onClick={retry}>
              Try again
            </Button>
          </p>
        )}
        {!list && !error && <Skeleton className="h-64" />}
        {list && (
          <p role="status" className="text-sm text-muted-foreground">
            {narrowed
              ? `${found.length} of ${count(list.length, "record")}`
              : `${count(list.length, "record")}, newest first`}
          </p>
        )}
        {list && found.length === 0 && (
          <Empty className="border">
            <EmptyHeader>
              <EmptyTitle>
                {list.length === 0 ? "No records yet" : "Nothing found"}
              </EmptyTitle>
              <EmptyDescription>
                {list.length === 0
                  ? "Everything that is saved shows up here."
                  : "Try fewer words, or another status or site."}
              </EmptyDescription>
            </EmptyHeader>
          </Empty>
        )}
        <ul className="grid gap-2 empty:hidden">
          {found.slice(0, most).map((r) => (
            <RecordRow
              key={r.record}
              record={r}
              family={family}
              to={linkTo({ page: "records", record: r.record })}
              current={r.record === open}
            />
          ))}
        </ul>
        {found.length > most && (
          <Button variant="outline" onClick={() => setMost(most + AT_ONCE)}>
            Show more ({found.length - most} left)
          </Button>
        )}
      </div>
    </div>
  );
}

function RecordRow(
  { record: r, family, to, current }: {
    record: FiledRecord;
    family: Family;
    to: string;
    current: boolean;
  },
) {
  const link = useAppLink(to);
  const people = r.mayBe.people.map((id) => nameOf(family, id));
  return (
    <li>
      <a
        {...link}
        aria-current={current ? "true" : undefined}
        className={cn(
          "flex cursor-pointer items-center gap-2 rounded-lg border bg-card p-3 text-sm hover:bg-accent",
          current && "border-primary",
        )}
      >
        <span className="grid min-w-0 flex-1 gap-1">
          <span className="font-semibold wrap-anywhere">{r.title}</span>
          <span className="text-muted-foreground">{aboutText(r)}</span>
          {people.length > 0 && (
            <span className="text-muted-foreground">
              May be about {people.slice(0, 3).join(", ")}
              {people.length > 3 && ` and ${people.length - 3} more`}
              {r.mayBe.from === "note" && ` (${howKnown(r).toLowerCase()})`}
            </span>
          )}
          <RecordMarks record={r} />
        </span>
        <ChevronRight aria-hidden className="size-4 shrink-0 text-muted-foreground" />
      </a>
    </li>
  );
}
