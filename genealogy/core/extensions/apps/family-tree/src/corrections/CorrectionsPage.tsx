import { useEffect, useMemo, useState } from "react";
import { ExternalLink } from "lucide-react";
import {
  useAppLink,
  useDataChanges,
  useRequest,
  useSwamp,
} from "@swamp-club/app-sdk/react";
import {
  Button,
  Empty,
  EmptyDescription,
  EmptyHeader,
  EmptyTitle,
  Skeleton,
  Spinner,
  toast,
} from "@swamp-club/ui";
import type { useMethods } from "../data/hooks.ts";
import { allCorrections, TYPE } from "../data/queries.ts";
import { readCorrections, type SavedCorrection } from "../data/stored.ts";
import type { LinkTo } from "../routes.ts";
import { type Family, nameOf } from "../tree/pedigree.ts";
import { Fold } from "../ui/Fold.tsx";
import { count, dayText, upper } from "../ui/text.ts";

type Status = SavedCorrection["status"];
type Mark = ReturnType<typeof useMethods>["markCorrection"];
/** What can be done next, for each state. */
const NEXT: Record<Status, [Status, string][]> = {
  open: [["reported", "I reported it"], ["declined", "Leave it"]],
  reported: [["fixed", "It's fixed"], ["declined", "They said no"]],
  fixed: [["open", "Open it again"]],
  declined: [["open", "Open it again"]],
};

function headingText(loaded: boolean, openCount: number): string {
  if (!loaded) return "Corrections";
  if (openCount === 0) return "Nothing to correct";
  return `${count(openCount, "correction")} to report`;
}

/** Mistakes on other people's websites, for the owner to report. */
export function CorrectionsPage(
  { family, linkTo, mark }: { family: Family; linkTo: LinkTo; mark: Mark },
) {
  const { data, error, refetch } = useRequest("data.query", {
    predicate: allCorrections,
    limit: 1000,
  });
  const { version } = useDataChanges({ types: [TYPE.person] });
  useEffect(() => {
    if (version === 0) return;
    const timer = setTimeout(refetch, 500);
    return () => clearTimeout(timer);
  }, [version, refetch]);
  const all = useMemo(
    () => readCorrections(data?.data.results ?? []),
    [data],
  );
  const list = (...statuses: Status[]) =>
    all.filter((c) => statuses.includes(c.status));
  const open = list("open");
  const reported = list("reported");
  const closed = list("fixed", "declined");
  const show = (corrections: SavedCorrection[]) => (
    <ul className="grid gap-3">
      {corrections.map((c) => (
        <Item
          key={`${c.person} ${c.name}`}
          correction={c}
          family={family}
          linkTo={linkTo}
          mark={mark}
        />
      ))}
    </ul>
  );

  return (
    <div className="size-full overflow-auto">
      <div className="mx-auto grid max-w-3xl gap-4 p-3 pb-10 sm:p-6">
        <h1 className="text-xl font-bold">
          {headingText(Boolean(data), open.length)}
        </h1>
        {error && (
          <p role="alert" className="text-sm text-destructive">{error}</p>
        )}
        {!data && !error && <Skeleton className="h-32" />}
        {data && all.length === 0 && (
          <Empty className="border">
            <EmptyHeader>
              <EmptyTitle>No mistakes noted yet</EmptyTitle>
              <EmptyDescription>
                When you or something proven shows a website is wrong about one
                of your people, it goes here.
              </EmptyDescription>
            </EmptyHeader>
          </Empty>
        )}
        {open.length > 0 && show(open)}
        {reported.length > 0 && (
          <Fold title={`${reported.length} reported, waiting on the site`}>
            {show(reported)}
          </Fold>
        )}
        {closed.length > 0 && (
          <Fold title={`${closed.length} done`}>{show(closed)}</Fold>
        )}
      </div>
    </div>
  );
}

function Item(
  { correction: c, family, linkTo, mark }: {
    correction: SavedCorrection;
    family: Family;
    linkTo: LinkTo;
    mark: Mark;
  },
) {
  const { app } = useSwamp();
  const [busy, setBusy] = useState<Status | null>(null);
  const name = nameOf(family, family.idOf(c.person));
  const person = useAppLink(linkTo({ page: "tree", person: c.person }));
  const set = async (status: Status) => {
    setBusy(status);
    try {
      await mark(c, status);
    } catch (reason) {
      toast.error("That wasn't saved", {
        description: reason instanceof Error ? reason.message : String(reason),
      });
    } finally {
      setBusy(null);
    }
  };
  return (
    <li className="grid gap-2 rounded-lg border bg-card p-3 text-sm sm:p-4">
      <p className="flex flex-wrap items-baseline justify-between gap-x-3">
        <a
          {...person}
          className="cursor-pointer text-base font-bold text-primary underline underline-offset-4"
        >
          {name}
        </a>
        <a
          href={c.url}
          target="_blank"
          rel="noreferrer"
          className="inline-flex items-center gap-1 text-primary underline underline-offset-4"
        >
          {c.site} <ExternalLink aria-hidden className="size-3.5" />
        </a>
      </p>
      <dl className="grid grid-cols-[auto_1fr] gap-x-3 gap-y-1">
        <dt className="text-muted-foreground">{upper(c.about)}</dt>
        <dd>
          <del className="text-muted-foreground">{c.says}</del>{" "}
          <span aria-hidden>→</span> <ins className="font-semibold no-underline">
            {c.shouldSay}
          </ins>
        </dd>
        <dt className="text-muted-foreground">Why</dt>
        <dd>{c.because}</dd>
      </dl>
      <p className="flex flex-wrap items-center gap-2">
        {NEXT[c.status].map(([status, label]) => (
          <Button
            key={status}
            variant={status === "declined" ? "ghost" : "outline"}
            size="sm"
            disabled={busy !== null || app.local}
            aria-label={`${label}: ${name}, ${c.about}, on ${c.site}`}
            onClick={() => void set(status)}
          >
            {busy === status && <Spinner />} {label}
          </Button>
        ))}
        {c.status !== "open" && (
          <span className="text-muted-foreground">
            {c.status === "declined" ? "Left as it is" : upper(c.status)}{" "}
            {dayText(c.statusAt)}
          </span>
        )}
      </p>
    </li>
  );
}
