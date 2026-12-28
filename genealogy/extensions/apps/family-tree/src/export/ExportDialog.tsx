import { useMemo, useState } from "react";
import { Download } from "lucide-react";
import { useSaveFile, useSwamp } from "@swamp-club/app-sdk/react";
import {
  Button,
  Dialog,
  DialogContent,
  DialogDescription,
  DialogHeader,
  DialogTitle,
  DialogTrigger,
  Spinner,
} from "@swamp-club/ui";
import { allCitations, allProfiles, queryAll } from "../data/queries.ts";
import { type Profile, readProfile, readShareable } from "../data/stored.ts";
import type { View } from "../data/view.ts";
import { count } from "../ui/text.ts";
import { type Audience, buildExport, type Export } from "./export.ts";

export function ExportDialog(
  { view, root }: { view: View; /** Whose tree is showing. */ root: string },
) {
  const { client } = useSwamp();
  const { supported, status, error: notSaved, save } = useSaveFile();
  const [profiles, setProfiles] = useState<Map<string, Profile> | null>(null);
  const [shareableRecords, setShareableRecords] = useState<
    Map<string, boolean> | null
  >(null);
  const [error, setError] = useState<string | null>(null);

  // Fetched each time, since a person or record may just have been made private.
  const load = async () => {
    setProfiles(null);
    setShareableRecords(null);
    setError(null);
    try {
      const [savedProfiles, savedCitations] = await Promise.all([
        queryAll(client, allProfiles),
        queryAll(client, allCitations),
      ]);
      setProfiles(
        new Map(savedProfiles.flatMap((item) => {
          const profile = readProfile([item]);
          return profile ? [[item.modelName, profile] as const] : [];
        })),
      );
      setShareableRecords(
        new Map(savedCitations.map((item) => [
          item.modelName,
          readShareable([item]),
        ])),
      );
    } catch (reason) {
      setError(reason instanceof Error ? reason.message : String(reason));
    }
  };
  // Worked out ahead: the dashboard only takes a file straight after a click.
  const ready = useMemo(
    () =>
      profiles && shareableRecords && {
        family: buildExport(
          view,
          profiles,
          "family",
          new Date(),
          root,
          shareableRecords,
        ),
        public: buildExport(
          view,
          profiles,
          "public",
          new Date(),
          root,
          shareableRecords,
        ),
      },
    [view, profiles, shareableRecords, root],
  );

  const name = view.people.find((p) => p.id === root)?.name ?? root;
  return (
    <Dialog onOpenChange={(open) => open && void load()}>
      <DialogTrigger asChild>
        <Button variant="ghost" size="sm" aria-label="Download the tree">
          <Download aria-hidden />
          <span className="hidden lg:inline">Download</span>
        </Button>
      </DialogTrigger>
      <DialogContent className="max-h-[90dvh] overflow-auto">
        <DialogHeader>
          <DialogTitle>Download the tree for {name}</DialogTitle>
          <DialogDescription>
            Only their own line: them and their ancestors. The{" "}
            <code>json</code> file has everything about them. The{" "}
            <code>csv</code> opens in a spreadsheet.
          </DialogDescription>
        </DialogHeader>
        {error && (
          <p role="alert" className="text-sm text-destructive">{error}</p>
        )}
        {!ready && !error && (
          <p className="flex items-center gap-2 text-sm">
            <Spinner /> Getting everyone's details…
          </p>
        )}
        {ready && (
          <>
            <Choice
              audience="family"
              made={ready.family}
              disabled={!supported}
              onSave={save}
            >
              {count(ready.family.tree.people.length, "person", "people")}, living people and private notes included. Keep it in the family.
            </Choice>
            <Choice
              audience="public"
              made={ready.public}
              disabled={!supported}
              onSave={save}
            >
              {count(ready.public.tree.people.length, "person", "people")}. Left
              out: {ready.public.leftOut.living} living. Any text naming them is
              left out too. Read it before you share it: a story can still hint
              at someone who isn't on file.
            </Choice>
          </>
        )}
        {!supported && (
          <p className="text-sm">
            This dashboard can't start downloads. Swamp needs an update.
          </p>
        )}
        <p aria-live="polite" className="text-sm">
          {status === "started" && "Download started."}
          {notSaved && notSaved.message}
        </p>
      </DialogContent>
    </Dialog>
  );
}

function Choice(
  { audience, made, disabled, onSave, children }: {
    audience: Audience;
    made: Export;
    disabled: boolean;
    onSave: (file: { name: string; data: string }) => Promise<boolean>;
    children: React.ReactNode;
  },
) {
  const empty = made.tree.people.length === 0;
  return (
    <section className="grid gap-2 border-t pt-3 text-sm">
      <h3 className="font-bold">
        {audience === "public" ? "For anyone" : "For the family"}
      </h3>
      <p>{children}</p>
      <div className="flex flex-wrap gap-2">
        {(["json", "csv"] as const).map((kind) => (
          <Button
            key={kind}
            variant="outline"
            disabled={disabled || empty}
            // A name can be long, and a phone is narrow.
            className="h-auto min-h-9 max-w-full text-left break-all whitespace-normal"
            onClick={() =>
              void onSave({ name: made.names[kind], data: made[kind] })}
          >
            <Download aria-hidden /> {made.names[kind]}
          </Button>
        ))}
      </div>
    </section>
  );
}
