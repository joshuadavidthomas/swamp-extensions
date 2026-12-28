import { useEffect, useMemo, useRef } from "react";
import { X } from "lucide-react";
import { Button, Skeleton } from "@swamp-club/ui";
import { useDetails } from "../data/hooks.ts";
import type { ViewRecord } from "../data/view.ts";
import { RecordBody } from "../record/RecordBody.tsx";
import type { LinkTo } from "../routes.ts";
import type { Showing } from "../scan/ScanViewer.tsx";
import type { Family } from "../tree/pedigree.ts";
import { StateMark } from "../ui/marks.tsx";
import { dayText } from "../ui/text.ts";
import { howKnown, PersonName, RecordMarks } from "./parts.tsx";
import { NO_SITE } from "./list.ts";
import type { RecordList } from "./useRecordList.ts";

/** One record in full: what it says, what rests on it and its scans. */
export function RecordPanel(
  { record, records, family, known, linkTo, onScan, onClose }: {
    record: string;
    records: RecordList;
    family: Family;
    known: Map<string, ViewRecord>;
    linkTo: LinkTo;
    onScan: (showing: Showing) => void;
    onClose: () => void;
  },
) {
  const { details, error } = useDetails([], [record]);
  const detail = details?.records.get(record);
  const listed = useMemo(
    () => records.list?.find((r) => r.record === record),
    [records.list, record],
  );
  const heading = useRef<HTMLHeadingElement>(null);
  const body = useRef<HTMLDivElement>(null);
  useEffect(() => {
    body.current?.scrollTo(0, 0);
    // On a phone this covers the list, so reading starts here.
    if (matchMedia("(max-width: 767px)").matches) heading.current?.focus();
  }, [record]);

  return (
    <aside
      aria-label="Record"
      className="absolute inset-0 z-20 flex flex-col bg-card text-card-foreground md:left-auto md:w-[27.5rem] md:border-l md:shadow-lg"
    >
      <header className="flex items-start gap-3 border-b px-4 py-3">
        <div className="grid min-w-0 flex-1 gap-1">
          <h2
            ref={heading}
            tabIndex={-1}
            className="text-lg leading-tight font-bold wrap-anywhere outline-none"
          >
            {listed?.title ?? detail?.citation?.title ?? record}
          </h2>
          {listed && <RecordMarks record={listed} />}
        </div>
        <Button variant="ghost" size="icon" aria-label="Close" onClick={onClose}>
          <X />
        </Button>
      </header>
      <div
        ref={body}
        className="min-h-0 flex-1 overflow-auto px-4 pb-10 text-sm wrap-anywhere"
      >
        <section className="grid gap-2 border-b py-4">
          {error && <p role="alert" className="text-destructive">{error}</p>}
          {!details && !error && <Skeleton className="h-32" />}
          {details && (
            <RecordBody
              name={record}
              record={detail}
              problem={known.get(record)?.problem}
              onScan={onScan}
            />
          )}
          <p className="text-muted-foreground">
            <code>{record}</code>
            {listed && (listed.site === NO_SITE
              ? `, added ${dayText(listed.added)}`
              : `, from ${listed.site}, added ${dayText(listed.added)}`)}
          </p>
        </section>
        {listed && (
          <>
            <section className="grid gap-2 border-b py-4">
              <h3 className="text-base font-bold">What rests on it</h3>
              {listed.claims.length + listed.events.length === 0 && (
                <p className="text-muted-foreground">
                  Nothing yet. No claim cites it, and nobody's events do.
                </p>
              )}
              <ul className="grid gap-3 empty:hidden">
                {listed.claims.map((name) => {
                  const claim = family.claims.get(name);
                  return (
                    <li key={name} className="grid gap-0.5">
                      {claim
                        ? (
                          <>
                            <span>{claim.says}</span>
                            <StateMark claim={claim} />
                            <PersonName
                              family={family}
                              linkTo={linkTo}
                              person={family.idOf(claim.subject)}
                            />
                          </>
                        )
                        : (
                          <span>
                            <code>{name}</code>{" "}
                            <span className="text-muted-foreground">
                              (new since the tree was built)
                            </span>
                          </span>
                        )}
                    </li>
                  );
                })}
                {listed.events.map((person) => (
                  <li key={person}>
                    An event of{" "}
                    <PersonName
                      family={family}
                      linkTo={linkTo}
                      person={person}
                    />
                  </li>
                ))}
              </ul>
            </section>
            <section className="my-4 grid gap-2 rounded-md border border-dashed bg-muted/50 p-3">
              <h3 className="font-bold">May be about</h3>
              {listed.mayBe.people.length === 0
                ? (
                  <p className="text-muted-foreground">
                    {listed.mayBe.from === "said"
                      ? `Nobody on file. ${howKnown(listed)}.`
                      : "Nobody has said."}
                  </p>
                )
                : (
                  <>
                    <ul className="grid gap-1">
                      {listed.mayBe.people.map((person) => (
                        <li key={person}>
                          <PersonName
                            family={family}
                            linkTo={linkTo}
                            person={person}
                          />
                        </li>
                      ))}
                    </ul>
                    <p className="text-muted-foreground">
                      {howKnown(listed)}. It isn't evidence, and it may be about
                      somebody else.
                    </p>
                  </>
                )}
            </section>
          </>
        )}
      </div>
    </aside>
  );
}
