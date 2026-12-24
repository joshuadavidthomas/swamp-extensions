import { useCallback, useEffect, useMemo, useState } from "react";
import { ClipboardCheck, ListTree, Network, RefreshCw } from "lucide-react";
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
import { ExportDialog } from "./export/ExportDialog.tsx";
import { PersonPanel } from "./person/PersonPanel.tsx";
import { ReviewPage } from "./review/ReviewPage.tsx";
import { pathOf, readPath, type Route } from "./routes.ts";
import { ScanViewer, type Showing } from "./scan/ScanViewer.tsx";
import { buildFamily } from "./tree/pedigree.ts";
import { type Folds, TreePage } from "./tree/TreePage.tsx";
import { timeText } from "./ui/text.ts";

/** Matches the person panel's width from `md` up. */
const PANEL = 440;

export function App() {
  const { app } = useSwamp();
  const { view, name, loading, error, retry, stale } = useTree();
  const { refresh, signOff } = useMethods(name);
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
  { view, stale, building, rebuild, signOff }: {
    view: View;
    stale: boolean;
    building: boolean;
    rebuild: () => Promise<void>;
    signOff: ReturnType<typeof useMethods>["signOff"];
  },
) {
  const { app, path, navigate } = useSwamp();
  const route = readPath(path);
  const family = useMemo(() => buildFamily(view), [view]);
  const known = useMemo(
    () => new Map(view.records.map((r) => [r.record, r])),
    [view],
  );
  const [folds, setFolds] = useState<Folds>(new Map());
  const [showing, setShowing] = useState<Showing | null>(null);
  const person = route.person && family.idOf(route.person);

  const page = route.page;
  const open = useCallback(
    (id: string) => navigate(pathOf({ page, person: id })),
    [navigate, page],
  );
  const close = useCallback(
    () => navigate(pathOf({ page, person: null })),
    [navigate, page],
  );
  useEffect(() => {
    if (!person || showing) return;
    const onKey = (e: KeyboardEvent) => {
      if (e.key === "Escape" && !e.defaultPrevented) close();
    };
    addEventListener("keydown", onKey);
    return () => removeEventListener("keydown", onKey);
  }, [person, showing, close]);

  const wide = useWide();
  return (
    <div className="flex h-full flex-col">
      <header className="flex items-center gap-1 border-b bg-card px-2 py-1.5 sm:gap-2 sm:px-3">
        <span className="mr-2 hidden font-bold md:inline">{app.title}</span>
        <nav aria-label="Pages" className="flex gap-1">
          <Tab
            route={{ page: "tree", person: page === "outline" ? person : null }}
            current={page === "tree"}
          >
            <Network aria-hidden className="size-4 -rotate-90" /> Tree
          </Tab>
          <Tab
            route={{ page: "outline", person: page === "tree" ? person : null }}
            current={page === "outline"}
          >
            <ListTree aria-hidden className="size-4" /> Outline
          </Tab>
          <Tab
            route={{ page: "review", person: null }}
            current={page === "review"}
          >
            <ClipboardCheck aria-hidden className="size-4" /> Review
            {view.toReview.length > 0 && (
              <Badge className="tabular-nums">{view.toReview.length}</Badge>
            )}
          </Tab>
        </nav>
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
              {building
                ? "Rebuilding"
                : stale
                ? "New research, rebuild"
                : `Built ${timeText(view.at)}`}
            </span>
            {stale && !building && (
              <span
                aria-hidden
                className="size-2 rounded-full bg-(--swamp-warning) sm:hidden"
              />
            )}
          </Button>
          <ExportDialog view={view} />
        </div>
      </header>
      <main className="relative min-h-0 flex-1 overflow-hidden">
        {page === "review"
          ? (
            <ReviewPage
              view={view}
              family={family}
              known={known}
              onScan={setShowing}
              signOff={signOff}
              onDecided={rebuild}
            />
          )
          : (
            <TreePage
              view={view}
              family={family}
              outline={page === "outline"}
              person={person}
              covered={person && wide ? PANEL : 0}
              folds={folds}
              setFolds={setFolds}
              onOpen={open}
            />
          )}
        {person && page !== "review" && (
          <PersonPanel
            key={person}
            view={view}
            family={family}
            person={person}
            page={page}
            known={known}
            onScan={setShowing}
            onClose={close}
            signOff={signOff}
            onDecided={rebuild}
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
  { route, current, children }: {
    route: Route;
    current: boolean;
    children: React.ReactNode;
  },
) {
  const link = useAppLink(pathOf(route));
  return (
    <a
      {...link}
      aria-current={current ? "page" : undefined}
      className={cn(
        "flex cursor-pointer items-center gap-1.5 rounded-md px-2 py-1.5 text-sm font-semibold sm:px-3",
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
