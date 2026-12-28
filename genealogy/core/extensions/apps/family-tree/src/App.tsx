import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import {
  ClipboardCheck,
  FileStack,
  ListTree,
  Network,
  PencilLine,
  RefreshCw,
} from "lucide-react";
import { useAppLink, useSwamp } from "@swamp-club/app-sdk/react";
import {
  Badge,
  Button,
  cn,
  Empty,
  EmptyContent,
  EmptyDescription,
  EmptyHeader,
  EmptyTitle,
  Spinner,
  toast,
} from "@swamp-club/ui";
import { useMethods, useTree } from "./data/hooks.ts";
import type { View } from "./data/view.ts";
import { CorrectionsPage } from "./corrections/CorrectionsPage.tsx";
import { ExportDialog } from "./export/ExportDialog.tsx";
import { PersonPanel } from "./person/PersonPanel.tsx";
import type { Sought } from "./records/list.ts";
import { RecordPanel } from "./records/RecordPanel.tsx";
import { EVERYTHING, RecordsPage } from "./records/RecordsPage.tsx";
import { useRecordList } from "./records/useRecordList.ts";
import { ReviewPage } from "./review/ReviewPage.tsx";
import { type LinkTo, pathOf, readPath, type Route } from "./routes.ts";
import { ScanViewer, type Showing } from "./scan/ScanViewer.tsx";
import {
  buildFamily,
  type Family,
  nameOf,
  rootFor,
  rootsOf,
} from "./tree/pedigree.ts";
import { RootPicker } from "./tree/RootPicker.tsx";
import { type Folds, TreePage } from "./tree/TreePage.tsx";
import { timeText } from "./ui/text.ts";

/** Matches the person panel's width from `md` up. */
const PANEL = 440;
const NO_FOLDS: Folds = new Map();

function rebuildLabel(
  building: boolean,
  stale: boolean,
  builtAt: string,
): string {
  if (building) return "Rebuilding";
  if (stale) return "New research, rebuild";
  return `Built ${timeText(builtAt)}`;
}

function pageTitle(
  page: Route["page"],
  family: Family,
  root: string,
): string {
  switch (page) {
    case "review":
      return "Review";
    case "corrections":
      return "Corrections";
    case "records":
      return "Records";
    default:
      return `Tree for ${nameOf(family, root)}`;
  }
}

export function App() {
  const { app } = useSwamp();
  const { view, name, loading, error, retry, stale } = useTree();
  const { refresh, signOff, markCorrection } = useMethods(name);
  const [building, setBuilding] = useState(false);
  const rebuild = useCallback(async () => {
    setBuilding(true);
    try {
      await refresh();
    } catch (reason) {
      toast.error("The tree wasn't rebuilt", {
        description: reason instanceof Error ? reason.message : String(reason),
      });
    } finally {
      setBuilding(false);
    }
  }, [refresh]);

  if (view) {
    return (
      <Shell
        view={view}
        stale={stale}
        building={building}
        rebuild={rebuild}
        signOff={signOff}
        markCorrection={markCorrection}
      />
    );
  }
  return (
    <main className="flex h-full items-center justify-center p-6">
      {loading && !error
        ? (
          <p className="flex items-center gap-2 text-sm text-muted-foreground">
            <Spinner /> Loading the tree…
          </p>
        )
        : (
          <Empty>
            <EmptyHeader>
              <EmptyTitle>
                {error ? "The tree couldn't be loaded" : "No tree yet"}
              </EmptyTitle>
              <EmptyDescription>
                {error ??
                  "It has to be built once before it can be shown here."}
              </EmptyDescription>
            </EmptyHeader>
            <EmptyContent>
              {error
                ? <Button variant="outline" onClick={retry}>Try again</Button>
                : (
                  <Button disabled={building || app.local} onClick={rebuild}>
                    {building && <Spinner />} Build the tree
                  </Button>
                )}
            </EmptyContent>
          </Empty>
        )}
    </main>
  );
}

function Shell(
  { view, stale, building, rebuild, signOff, markCorrection }: {
    view: View;
    stale: boolean;
    building: boolean;
    rebuild: () => Promise<void>;
    signOff: ReturnType<typeof useMethods>["signOff"];
    markCorrection: ReturnType<typeof useMethods>["markCorrection"];
  },
) {
  const { app, path, navigate } = useSwamp();
  const route = readPath(path);
  const roots = useMemo(() => rootsOf(view), [view]);
  const asked = route.root === null ? roots[0] : rootFor(view, route.root);
  const root = asked ?? roots[0];
  const family = useMemo(() => buildFamily(view, root), [view, root]);
  const known = useMemo(
    () => new Map(view.records.map((r) => [r.record, r])),
    [view],
  );
  /** What is folded in each tree, for when they come back to it. */
  const [allFolds, setAllFolds] = useState<Map<string, Folds>>(new Map());
  const folds = allFolds.get(root) ?? NO_FOLDS;
  const setFolds = useCallback((update: (old: Folds) => Folds) => {
    setAllFolds((was) => {
      const old = was.get(root) ?? NO_FOLDS;
      const now = update(old);
      return now === old ? was : new Map(was).set(root, now);
    });
  }, [root]);
  const [showing, setShowing] = useState<Showing | null>(null);
  const person = route.person && family.idOf(route.person);
  const { record } = route;
  const records = useRecordList(view);
  /** Kept here, so that looking at someone doesn't lose the search. */
  const [sought, setSought] = useState<Sought>(EVERYTHING);

  const page = route.page;
  const linkTo: LinkTo = useCallback((to) => {
    const start = to.root ?? root;
    return pathOf({
      page,
      person: null,
      record: null,
      ...to,
      root: start === roots[0] ? null : start,
    });
  }, [page, root, roots]);
  const open = useCallback(
    (id: string) => navigate(linkTo({ person: id })),
    [navigate, linkTo],
  );
  const close = useCallback(() => navigate(linkTo({})), [navigate, linkTo]);
  // The button that started another tree goes with the old one, so whoever
  // pressed it with a key or a screen reader carries on from the new tree.
  const main = useRef<HTMLElement>(null);
  const before = useRef(root);
  useEffect(() => {
    if (before.current === root) return;
    before.current = root;
    const at = document.activeElement;
    if (!at || at === document.body) main.current?.focus();
  }, [root]);
  useEffect(() => {
    if (!person && !record || showing) return;
    const onKey = (e: KeyboardEvent) => {
      if (e.key === "Escape" && !e.defaultPrevented) close();
    };
    addEventListener("keydown", onKey);
    return () => removeEventListener("keydown", onKey);
  }, [person, record, showing, close]);

  const wide = useWide();
  const renderPage = () => {
    switch (page) {
      case "review":
        return (
          <ReviewPage
            view={view}
            family={family}
            known={known}
            onScan={setShowing}
            signOff={signOff}
            onDecided={rebuild}
          />
        );
      case "corrections":
        return (
          <CorrectionsPage
            family={family}
            linkTo={linkTo}
            mark={markCorrection}
          />
        );
      case "records":
        return (
          <RecordsPage
            records={records}
            family={family}
            linkTo={linkTo}
            open={record}
            sought={sought}
            setSought={setSought}
          />
        );
      default:
        return (
          <TreePage
            // The panel beside it can be for the same person.
            key={`tree ${root}`}
            view={view}
            family={family}
            outline={page === "outline"}
            person={person}
            covered={person && wide ? PANEL : 0}
            folds={folds}
            setFolds={setFolds}
            linkTo={linkTo}
            onOpen={open}
          />
        );
    }
  };
  return (
    <div className="flex h-full flex-col">
      <header className="flex flex-wrap items-center gap-1 border-b bg-card px-2 py-1.5 sm:gap-2 sm:px-3">
        <span className="mr-2 hidden font-bold md:inline">{app.title}</span>
        <nav
          aria-label="Pages"
          className="flex max-w-full gap-0.5 overflow-x-auto sm:gap-1"
        >
          <Tab
            to={linkTo({
              page: "tree",
              person: page === "outline" ? person : null,
            })}
            current={page === "tree"}
          >
            <Network
              aria-hidden
              className="hidden size-4 -rotate-90 sm:block"
            />{" "}
            Tree
          </Tab>
          <Tab
            to={linkTo({
              page: "outline",
              person: page === "tree" ? person : null,
            })}
            current={page === "outline"}
          >
            <ListTree aria-hidden className="hidden size-4 sm:block" /> Outline
          </Tab>
          <Tab to={linkTo({ page: "review" })} current={page === "review"}>
            <ClipboardCheck aria-hidden className="hidden size-4 sm:block" />
            {" "}
            Review
            {view.toReview.length > 0 && (
              <Badge className="tabular-nums">{view.toReview.length}</Badge>
            )}
          </Tab>
          <Tab
            to={linkTo({ page: "corrections" })}
            current={page === "corrections"}
          >
            <PencilLine aria-hidden className="size-4" />
            <span className="sr-only sm:not-sr-only">Corrections</span>
          </Tab>
          <Tab to={linkTo({ page: "records" })} current={page === "records"}>
            <FileStack aria-hidden className="hidden size-4 sm:block" /> Records
          </Tab>
        </nav>
        <RootPicker
          family={family}
          roots={roots}
          onPick={(id) => navigate(linkTo({ root: id }))}
        />
        <div className="ml-auto flex items-center gap-1">
          <Button
            variant={stale ? "outline" : "ghost"}
            size="sm"
            disabled={building || app.local}
            onClick={rebuild}
            aria-label={stale
              ? "New research since the tree was built. Rebuild it"
              : "Rebuild the tree"}
            title={`Built ${timeText(view.at)}${
              stale ? ". There is newer research" : ""
            }`}
          >
            {building ? <Spinner /> : <RefreshCw aria-hidden />}
            <span className="hidden sm:inline">
              {rebuildLabel(building, stale, view.at)}
            </span>
            {stale && !building && (
              <span
                aria-hidden
                className="size-2 rounded-full bg-(--swamp-warning) sm:hidden"
              />
            )}
          </Button>
          <ExportDialog view={view} root={root} />
        </div>
      </header>
      <p
        role="status"
        className="border-b bg-secondary px-3 py-2 text-sm text-secondary-foreground empty:hidden"
      >
        {asked === null &&
          `Nobody on file is called ${route.root}. This is the tree for ${
            nameOf(family, root)
          }.`}
      </p>
      <main
        ref={main}
        tabIndex={-1}
        aria-label={pageTitle(page, family, root)}
        className="relative min-h-0 flex-1 overflow-hidden outline-none"
      >
        {renderPage()}
        {person && (page === "tree" || page === "outline") && (
          <PersonPanel
            key={person}
            view={view}
            family={family}
            person={person}
            linkTo={linkTo}
            known={known}
            records={records}
            onScan={setShowing}
            onClose={close}
            signOff={signOff}
            onDecided={rebuild}
          />
        )}
        {record && (
          <RecordPanel
            key={record}
            record={record}
            records={records}
            family={family}
            known={known}
            linkTo={linkTo}
            onScan={setShowing}
            onClose={close}
          />
        )}
      </main>
      <ScanViewer
        showing={showing}
        onClose={() => setShowing(null)}
        onMove={(at) => setShowing((was) => was && { ...was, at })}
      />
    </div>
  );
}

function Tab(
  { to, current, children }: {
    to: string;
    current: boolean;
    children: React.ReactNode;
  },
) {
  const link = useAppLink(to);
  return (
    <a
      {...link}
      aria-current={current ? "page" : undefined}
      className={cn(
        "flex shrink-0 cursor-pointer items-center gap-1.5 rounded-md px-2 py-1.5 text-sm font-semibold sm:px-3",
        current
          ? "bg-secondary text-secondary-foreground"
          : "text-muted-foreground hover:bg-accent",
      )}
    >
      {children}
    </a>
  );
}

function useWide(): boolean {
  const [wide, setWide] = useState(() =>
    matchMedia("(min-width: 768px)").matches
  );
  useEffect(() => {
    const query = matchMedia("(min-width: 768px)");
    const update = () => setWide(query.matches);
    query.addEventListener("change", update);
    return () => query.removeEventListener("change", update);
  }, []);
  return wide;
}
