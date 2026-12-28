import { useEffect, useMemo, useRef, useState } from "react";
import { Heart, Network, X } from "lucide-react";
import { useDataChanges, useRequest, useAppLink } from "@swamp-club/app-sdk/react";
import { Badge, Button, Skeleton } from "@swamp-club/ui";
import { type LoadedDetails, useDetails } from "../data/hooks.ts";
import { ownedBy, storiesOf, TYPE } from "../data/queries.ts";
import {
  byOwner,
  type Event,
  inOrder,
  type Participant,
  readProfile,
  readStories,
  readTreeChecks,
  type Story,
} from "../data/stored.ts";
import type { View, ViewClaim, ViewRecord } from "../data/view.ts";
import { ClaimBody } from "../record/ClaimBody.tsx";
import { RecordBody } from "../record/RecordBody.tsx";
import { OnFile } from "../records/OnFile.tsx";
import type { RecordList } from "../records/useRecordList.ts";
import type { LinkTo } from "../routes.ts";
import { ApproveLink, type Deciding } from "../review/ApproveLink.tsx";
import { basisShown } from "../review/seen.ts";
import type { Showing } from "../scan/ScanViewer.tsx";
import {
  childrenOf,
  claimsAbout,
  type Family,
  idsOf,
  nameOf,
  relationAt,
} from "../tree/pedigree.ts";
import { siblingsOf, spousesOf } from "../tree/relatives.ts";
import { Fold } from "../ui/Fold.tsx";
import { DeadEndMark, StateMark } from "../ui/marks.tsx";
import { count, dayText, lifespan, upper, words } from "../ui/text.ts";

type Props = Deciding & {
  view: View;
  family: Family;
  person: string;
  linkTo: LinkTo;
  known: Map<string, ViewRecord>;
  records: RecordList;
  onScan: (showing: Showing) => void;
  onClose: () => void;
};

const participantRecord = (p: Participant): string[] =>
  "nameRef" in p ? [p.nameRef.split("#")[0]] : [];
const participantId = (p: Participant): string =>
  "person" in p ? p.person : p.nameRef;

function keyEvents(events: Event[]): { key: string; event: Event }[] {
  const seen = new Map<string, number>();
  return events.map((event) => {
    const base = [
      event.type,
      event.label ?? "",
      event.date ?? "",
      event.place ?? "",
      event.note ?? "",
      event.records.join(","),
    ].join("\0");
    const n = (seen.get(base) ?? 0) + 1;
    seen.set(base, n);
    return { key: n === 1 ? base : `${base}#${n}`, event };
  });
}

export function PersonPanel(
  {
    view,
    family,
    person,
    linkTo,
    known,
    records,
    onScan,
    onClose,
    signOff,
    onDecided,
  }: Props,
) {
  const summary = family.people.get(person);
  const ids = idsOf(family, person);
  const claims = useMemo(() => claimsAbout(family, person), [family, person]);
  const { data, error, refetch } = useRequest("data.query", {
    predicate: ownedBy("person", ids),
    limit: 500,
  });
  const { version } = useDataChanges({ behaviors: ids, types: [TYPE.person] });
  useEffect(() => {
    if (version > 0) refetch();
  }, [version, refetch]);
  const saved = useMemo(
    () => byOwner(data?.data.results ?? []),
    [data],
  );
  const profiles = ids.flatMap((id) => {
    const profile = readProfile(saved.get(id) ?? []);
    return profile ? [{ id, profile }] : [];
  });
  const events = inOrder(profiles.flatMap(({ profile }) => profile.events ?? []));
  const keyedEvents = keyEvents(events);
  const checks = readTreeChecks([...saved.values()].flat());
  const life = profiles.flatMap(({ id, profile }) =>
    profile.story ? [{ id, story: profile.story }] : []
  );
  const told = useRequest("data.query", {
    predicate: storiesOf(ids),
    limit: 500,
  });
  const chronicle = useDataChanges({ types: [TYPE.chronicle] });
  const { refetch: askForStories } = told;
  useEffect(() => {
    if (chronicle.version > 0) askForStories();
  }, [chronicle.version, askForStories]);
  const stories = useMemo(
    () => readStories(told.data?.data.results ?? []),
    [told.data],
  );
  const children = childrenOf(family, person);
  const spouses = useMemo(() => spousesOf(family, person), [family, person]);
  const siblings = useMemo(() => siblingsOf(family, person), [family, person]);
  const loaded = useDetails(
    [...new Set([...claims, ...children].map((c) => c.claim))],
    [
      ...new Set([
        ...events.flatMap((e) => [
          ...e.records,
          // A name in a record is looked up there.
          ...e.participants.flatMap(participantRecord),
        ]),
        ...stories.flatMap((s) => s.records),
      ]),
    ],
  );
  const { details, error: detailsError } = loaded;
  const shared = { family, linkTo, loaded, known, onScan };

  const heading = useRef<HTMLHeadingElement>(null);
  const body = useRef<HTMLDivElement>(null);
  useEffect(() => {
    body.current?.scrollTo(0, 0);
    // On a phone this covers the tree, so reading starts here.
    if (matchMedia("(max-width: 767px)").matches) heading.current?.focus();
  }, [person]);

  const places = family.whereIs.get(person) ?? [];
  const deadEnd = family.deadEnds.get(person);
  const parentLinks = claims.filter((c): c is ViewClaim & { object: string } =>
    (c.kind === "father" || c.kind === "mother") &&
    c.status !== "set_aside" &&
    Boolean(c.object)
  );
  const approve = (c: ViewClaim) => {
    const detail = details?.claims.get(c.claim);
    return (
      <ApproveLink
        claim={c}
        seen={detail && basisShown(detail, details!.records)}
        signOff={signOff}
        onDecided={onDecided}
      />
    );
  };
  const waiting = new Set(view.toReview.map((c) => c.claim));

  return (
    <aside
      aria-label={summary?.name ?? person}
      className="absolute inset-0 z-20 flex flex-col bg-card text-card-foreground md:left-auto md:w-[27.5rem] md:border-l md:shadow-lg"
    >
      <header className="flex items-start gap-3 border-b px-4 py-3">
        <div className="min-w-0 flex-1">
          <h2
            ref={heading}
            tabIndex={-1}
            className="text-lg leading-tight font-bold outline-none"
          >
            {summary?.name ?? person}
          </h2>
          <p className="text-sm text-muted-foreground">
            {summary ? lifespan(summary) : "Nothing on file but the name"}
          </p>
          {summary?.status === "living" && (
            <div className="mt-1.5 flex flex-wrap gap-1.5">
              <Badge variant="outline">
                <Heart aria-hidden /> Living
              </Badge>
            </div>
          )}
          {summary && person !== family.root.person && (
            <TreeFromHere to={linkTo({ root: person })} />
          )}
        </div>
        <Button
          variant="ghost"
          size="icon"
          aria-label="Close"
          onClick={onClose}
        >
          <X />
        </Button>
      </header>
      <div ref={body} className="min-h-0 flex-1 overflow-auto px-4 pb-10">
        <Section title="In the tree">
          {places.length === 0 && (
            <p>Not an ancestor of {nameOf(family, family.root.person)}.</p>
          )}
          {places.slice(0, 6).map((p) => (
            <p key={p.key}>
              {relationAt(p)}{" "}
              {p.number && (
                <span className="text-muted-foreground">
                  (number {p.number}, generation {p.generation})
                </span>
              )}
              {!p.settled && p.via && (
                <span className="block text-muted-foreground">
                  Not settled: a link between here and the start is probable or
                  a draft.
                </span>
              )}
            </p>
          ))}
          {places.length > 6 && <p>And {places.length - 6} more places.</p>}
          {summary && summary.variants.length > 0 && (
            <p>
              <span className="text-muted-foreground">Also written:</span>{" "}
              {summary.variants.join(", ")}
            </p>
          )}
          <dl className="grid gap-1.5 pt-1">
            {(["father", "mother"] as const).map((role) => {
              const links = parentLinks.filter((c) => c.kind === role);
              return (
                <Relation key={role} title={upper(role)}>
                  {links.length === 0 && (
                    <span className="text-muted-foreground">
                      Nobody suggested
                    </span>
                  )}
                  {links.map((c) => (
                    <PersonLink
                      key={c.claim}
                      family={family}
                      linkTo={linkTo}
                      person={family.idOf(c.object)}
                      claim={c}
                      action={approve(c)}
                    />
                  ))}
                </Relation>
              );
            })}
            {siblings.length > 0 && (
              <Relation title={siblings.length === 1 ? "Sibling" : "Siblings"}>
                {siblings.map((s) => (
                  <PersonLink
                    key={s.person}
                    family={family}
                    linkTo={linkTo}
                    person={s.person}
                    note={s.shares}
                    claim={s.claim}
                  />
                ))}
              </Relation>
            )}
            {spouses.length > 0 && (
              <Relation title={spouses.length === 1 ? "Spouse" : "Spouses"}>
                {spouses.map((s) => (
                  <PersonLink
                    key={s.person}
                    family={family}
                    linkTo={linkTo}
                    person={s.person}
                    claim={s.claim}
                    action={approve(s.claim)}
                  />
                ))}
              </Relation>
            )}
            {children.length > 0 && (
              <Relation title={children.length === 1 ? "Child" : "Children"}>
                {children.map((c) => (
                  <PersonLink
                    key={c.claim}
                    family={family}
                    linkTo={linkTo}
                    person={family.idOf(c.subject)}
                    claim={c}
                    action={approve(c)}
                  />
                ))}
              </Relation>
            )}
          </dl>
        </Section>

        {deadEnd && (
          <Section title="Dead end">
            <DeadEndMark deadEnd={deadEnd} />
            <p className="whitespace-pre-line">
              No {deadEnd.missing.join(" or ")} suggested.{" "}
              {deadEnd.why.replace(/\.?$/, ".")}
            </p>
            {deadEnd.investigating && <p>Somebody is looking into it now.</p>}
            {deadEnd.questions.length > 0 && (
              <p className="text-muted-foreground">
                Question: {deadEnd.questions.map(words).join(", ")}
              </p>
            )}
            <p className="text-muted-foreground">
              {deadEnd.lastTreeCheck
                ? `Public trees last checked ${dayText(deadEnd.lastTreeCheck)}`
                : "Public trees never checked"}
              {deadEnd.treeCheckDue && deadEnd.lastTreeCheck && ", due again"}.
            </p>
          </Section>
        )}

        {(error || detailsError || told.error) && (
          <p role="alert" className="mt-4 text-sm text-destructive">
            {error ?? detailsError ?? told.error}
          </p>
        )}
        {!data && !error && <Skeleton className="mt-4 h-32" />}

        {keyedEvents.length > 0 && (
          <Section title="Events">
            <ul className="grid gap-2">
              {keyedEvents.map(({ key, event }) => (
                <EventView key={key} event={event} {...shared} />
              ))}
            </ul>
          </Section>
        )}

        {life.length > 0 && (
          <Section title="Story">
            {life.map(({ id, story }) => (
              <p key={id} className="leading-relaxed whitespace-pre-wrap">
                {story}
              </p>
            ))}
          </Section>
        )}

        {stories.length > 0 && (
          <Section title="Stories they are in">
            {stories.map((story) => (
              <StoryView key={story.name} story={story} {...shared} />
            ))}
          </Section>
        )}

        {claims.length > 0 && (
          <Section title="Claims and evidence">
            {claims.map((c) => {
              const detail = details?.claims.get(c.claim);
              return (
                <div key={c.claim} className="border-t first:border-t-0">
                  <Fold
                    title={
                      <span className="grid min-w-0 gap-0.5 font-normal">
                        <span className="font-semibold">{c.says}</span>
                        <StateMark claim={c} />
                      </span>
                    }
                  >
                    {c.why.length > 0 && c.status !== "signed_off" && (
                      <ul className="mb-2 list-disc pl-5 text-sm text-muted-foreground">
                        {c.why.map((w) => <li key={w}>{w}</li>)}
                      </ul>
                    )}
                    <div className="mb-3 empty:hidden">{approve(c)}</div>
                    {waiting.has(c.claim) && (
                      <ReviewLink to={linkTo({ page: "review" })} />
                    )}
                    {detail
                      ? (
                        <ClaimBody
                          claim={detail}
                          records={details!.records}
                          known={known}
                          onScan={onScan}
                        />
                      )
                      : <Skeleton className="h-20" />}
                  </Fold>
                </div>
              );
            })}
          </Section>
        )}

        <OnFile
          person={person}
          records={records}
          linkTo={linkTo}
          onScan={onScan}
        />

        {checks.length > 0 && (
          <Section title={`Public trees, ${count(checks.length, "check")}`}>
            <p className="text-muted-foreground">
              Clues only. They never count as evidence.
            </p>
            <ul className="grid gap-2">
              {checks.map((c) => (
                <li key={`${c.site} ${c.looked}`}>
                  <b>{c.site}</b>, {dayText(c.at)}: {c.looked}
                  <span className="block">{c.result}</span>
                </li>
              ))}
            </ul>
          </Section>
        )}
      </div>
    </aside>
  );
}

function Section(
  { title, children }: { title: string; children: React.ReactNode },
) {
  return (
    <section className="grid gap-2 border-b py-4 text-sm last:border-b-0">
      <h3 className="text-base font-bold">{title}</h3>
      {children}
    </section>
  );
}

function Relation(
  { title, children }: { title: string; children: React.ReactNode },
) {
  return (
    <div className="grid grid-cols-[5rem_1fr] gap-2">
      <dt className="text-muted-foreground">{title}</dt>
      <dd className="grid gap-1">{children}</dd>
    </div>
  );
}

function PersonLink(
  { family, linkTo, person, note, claim, action }: {
    family: Family;
    linkTo: LinkTo;
    person: string;
    note?: string;
    claim: ViewClaim;
    action?: React.ReactNode;
  },
) {
  const link = useAppLink(linkTo({ person }));
  return (
    <span className="flex flex-wrap items-center gap-x-2 gap-y-1">
      <a
        {...link}
        className="cursor-pointer font-semibold text-primary underline underline-offset-4"
      >
        {nameOf(family, person)}
      </a>
      {note && <span>{note}</span>}
      <StateMark claim={claim} />
      {action}
    </span>
  );
}

function TreeFromHere({ to }: { to: string }) {
  const link = useAppLink(to);
  return (
    <Button asChild variant="outline" size="sm" className="mt-2">
      <a {...link}>
        <Network aria-hidden className="-rotate-90" /> View tree from here
      </a>
    </Button>
  );
}

function ReviewLink({ to }: { to: string }) {
  const link = useAppLink(to);
  return (
    <p className="mb-2 text-sm">
      <a
        {...link}
        className="cursor-pointer text-primary underline underline-offset-4"
      >
        Review it
      </a>
    </p>
  );
}

type Shared = {
  family: Family;
  linkTo: LinkTo;
  loaded: LoadedDetails;
  known: Map<string, ViewRecord>;
  onScan: (showing: Showing) => void;
};

function EventView({ event, ...shared }: Shared & { event: Event }) {
  const { family, linkTo, loaded } = shared;
  const detail = [event.date, event.place, event.note].filter(Boolean);
  const nameIn = (ref: string) =>
    loaded.details?.records.get(ref.split("#")[0])?.people
      .find((p) => p.id === ref)?.name ?? "somebody";
  return (
    <li>
      <b>{upper(event.label ?? event.type)}</b>
      {detail.length > 0 && `: ${detail.join(", ")}`}
      {event.participants.length > 0 && (
        <span className="block text-muted-foreground">
          With {event.participants.map((p, i) => (
            <span key={`${participantId(p)}-${p.role}-${i}`}>
              {i > 0 && "; "}
              {"person" in p
                ? <Name family={family} linkTo={linkTo} person={p.person} />
                : nameIn(p.nameRef)}
              , {p.role}
            </span>
          ))}
        </span>
      )}
      <Records names={event.records} {...shared} />
    </li>
  );
}

function StoryView({ story, ...shared }: Shared & { story: Story }) {
  const about = [words(story.kind), story.date, story.place].filter(Boolean);
  return (
    <Fold
      title={
        <span className="grid min-w-0 gap-0.5 font-normal">
          <span className="font-semibold">{story.title}</span>
          <span className="text-muted-foreground">
            {upper(about.join(", "))}
          </span>
        </span>
      }
    >
      <p className="leading-relaxed whitespace-pre-wrap">{story.body}</p>
      <p className="mt-1 text-muted-foreground">
        By {story.by}.{" "}
        {story.visibility === "shareable" ? "Shareable" : "Private"}
      </p>
      <Records names={story.records} {...shared} />
    </Fold>
  );
}

function Name(
  { family, linkTo, person }: Pick<Shared, "family" | "linkTo"> & {
    person: string;
  },
) {
  const link = useAppLink(linkTo({ person: family.idOf(person) }));
  return (
    <a
      {...link}
      className="cursor-pointer text-primary underline underline-offset-4"
    >
      {nameOf(family, family.idOf(person))}
    </a>
  );
}

function recordButtonLabel(
  isOpen: boolean,
  index: number,
  total: number,
): string {
  if (isOpen) return "Hide the record";
  return total > 1 ? `Record ${index + 1}` : "Record";
}

/** A button for each record something rests on, which opens it below. */
function Records({ names, loaded, known, onScan }: Shared & { names: string[] }) {
  const [open, setOpen] = useState<string | null>(null);
  const titleOf = (name: string) =>
    loaded.details?.records.get(name)?.citation?.title ?? name;
  return (
    <>
      {names.map((name, i) => (
        <button
          key={name}
          type="button"
          aria-expanded={open === name}
          aria-label={`Record: ${titleOf(name)}`}
          className="mr-3 ml-1 cursor-pointer text-primary underline underline-offset-4"
          onClick={() => setOpen(open === name ? null : name)}
        >
          {recordButtonLabel(open === name, i, names.length)}
        </button>
      ))}
      {open && (
        <div className="mt-2 rounded-md border p-3">
          {loaded.loading && !loaded.details?.records.has(open)
            ? <Skeleton className="h-12" />
            : (
              <RecordBody
                name={open}
                record={loaded.details?.records.get(open)}
                problem={known.get(open)?.problem}
                onScan={onScan}
              />
            )}
        </div>
      )}
    </>
  );
}
