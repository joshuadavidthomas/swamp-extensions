import { useEffect, useMemo, useRef, useState } from "react";
import { CheckCheck, RotateCcw, TriangleAlert, Undo2, X } from "lucide-react";
import { useSwamp } from "@swamp-club/app-sdk/react";
import {
  Alert,
  AlertDescription,
  AlertDialog,
  AlertDialogCancel,
  AlertDialogContent,
  AlertDialogDescription,
  AlertDialogFooter,
  AlertDialogHeader,
  AlertDialogTitle,
  AlertTitle,
  Button,
  Checkbox,
  cn,
  Empty,
  EmptyDescription,
  EmptyHeader,
  EmptyTitle,
  Label,
  Skeleton,
  Spinner,
  Textarea,
  toast,
} from "@swamp-club/ui";
import { type SignOffInputs, useDetails } from "../data/hooks.ts";
import type { ClaimDetail } from "../data/stored.ts";
import type { View, ViewRecord, Waiting } from "../data/view.ts";
import { ClaimBody } from "../record/ClaimBody.tsx";
import type { Showing } from "../scan/ScanViewer.tsx";
import type { Family } from "../tree/pedigree.ts";
import { Fold } from "../ui/Fold.tsx";
import { StateMark } from "../ui/marks.tsx";
import { count } from "../ui/text.ts";
import { type Basis, basisShown, readRefusal, sameBasis } from "./seen.ts";

type Act = "approve" | "send_back";
type SignOff = (method: Act, inputs: SignOffInputs) => Promise<unknown>;
type Pending = {
  act: Act;
  claims: { claim: string; says: string; probable: boolean; firsthand: boolean }[];
  /** Taken when the question was asked, so nothing can slip in under it. */
  seen: Record<string, Basis>;
};

type Problem = { claim?: string; says?: string; said: string };

function failureSummary(act: Act, settled: number, total: number): string {
  if (act === "approve") return "Nothing was approved";
  if (settled === 0) return "Nothing was sent back";
  return `${settled} of ${total} were sent back`;
}

export function ReviewPage(
  { view, family, known, onScan, signOff, onDecided }: {
    view: View;
    family: Family;
    known: Map<string, ViewRecord>;
    onScan: (showing: Showing) => void;
    signOff: SignOff;
    onDecided: () => Promise<void>;
  },
) {
  const { app } = useSwamp();
  const [withPanel, setWithPanel] = useState(false);
  const byPanel = useMemo(
    () =>
      view.claims.filter((c) =>
        c.status === "signed_off" && c.approvedBy === "panel"
      ).map((c): Waiting => ({
        claim: c.claim,
        says: c.says,
        confidence: c.confidence ?? "proven",
        why: [],
        votes: c.votes ?? "",
        dissent: [],
      })),
    [view],
  );
  const waiting = view.toReview;
  const all = withPanel ? [...waiting, ...byPanel] : waiting;
  const { details, error, loading, reload } = useDetails(
    all.map((c) => c.claim),
  );

  const [chosen, setChosen] = useState<Set<string>>(new Set());
  const [changed, setChanged] = useState<Set<string>>(new Set());
  const [refused, setRefused] = useState<Map<string, string>>(new Map());
  /** What the last refusal said, kept by the buttons until it's dismissed. */
  const [problems, setProblems] = useState<Problem[]>([]);
  const [done, setDone] = useState<Map<string, Act>>(new Map());
  const [pending, setPending] = useState<Pending | null>(null);
  const [failure, setFailure] = useState("");
  const [note, setNote] = useState("");
  const [busy, setBusy] = useState(false);

  const shown = useMemo(
    () =>
      new Map(
        [...details?.claims ?? []].map(([name, claim]) => [
          name,
          basisShown(claim, details!.records),
        ]),
      ),
    [details],
  );
  // New evidence while the page is open: show it, and let go of the claim, so
  // that a click meant for the old version can't land on the new one.
  const before = useRef(new Map<string, Basis>());
  useEffect(() => {
    const moved = [...shown].filter(([name, basis]) => {
      const was = before.current.get(name);
      return was !== undefined && !sameBasis(was, basis);
    }).map(([name]) => name);
    for (const [name, basis] of shown) before.current.set(name, basis);
    if (moved.length === 0) return;
    setChanged((was) => new Set([...was, ...moved]));
    setChosen((was) => new Set([...was].filter((c) => !moved.includes(c))));
  }, [shown]);

  // A rebuilt tree says for itself what is still waiting.
  useEffect(() => {
    setDone(new Map());
    const still = new Set([...view.toReview, ...byPanel].map((c) => c.claim));
    setChosen((was) => new Set([...was].filter((c) => still.has(c))));
  }, [view, byPanel]);

  const choose = (claim: string, on: boolean) => {
    setChosen((was) => {
      const next = new Set(was);
      if (on) next.add(claim);
      else next.delete(claim);
      return next;
    });
    setChanged((was) => new Set([...was].filter((c) => c !== claim)));
    setRefused((was) => new Map([...was].filter(([c]) => c !== claim)));
  };
  const open = waiting.filter((c) => !done.has(c.claim) && shown.has(c.claim));
  const picked = all.filter((c) => chosen.has(c.claim) && !done.has(c.claim));
  const panelPicked = picked.some((c) => byPanel.includes(c));

  const ask = (act: Act) => {
    setProblems([]);
    setPending({
      act,
      claims: picked.map((c) => ({
        claim: c.claim,
        says: c.says,
        probable: c.confidence === "probable",
        firsthand: family.claims.get(c.claim)?.firsthand === true,
      })),
      seen: Object.fromEntries(
        picked.map((c) => [c.claim, shown.get(c.claim) ?? {}]),
      ),
    });
  };

  const decide = async (firsthand = false) => {
    if (!pending) return;
    const { act, claims, seen } = pending;
    const names = claims.map((c) => c.claim);
    // Approving is all or nothing. Each claim is sent back on its own.
    const batches = act === "approve" ? [names] : names.map((n) => [n]);
    const failed = new Map<string, string>();
    const general: string[] = [];
    const settled: string[] = [];
    setBusy(true);
    for (const batch of batches) {
      const theirs = Object.fromEntries(batch.map((n) => [n, seen[n]]));
      try {
        await signOff(
          act,
          act === "approve"
            ? { claims: batch, note, firsthand, seen: theirs }
            : { claim: batch[0], reason: note, seen: theirs },
        );
        settled.push(...batch);
      } catch (reason) {
        const message = reason instanceof Error
          ? reason.message
          : String(reason);
        const { byClaim, rest } = readRefusal(message, batch);
        for (const [claim, said] of byClaim) failed.set(claim, said);
        general.push(...rest);
      }
    }
    setFailure(failureSummary(act, settled.length, names.length));
    setBusy(false);
    setPending(null);
    setRefused(failed);
    setProblems([
      ...[...failed].map(([claim, said]) => ({
        claim,
        says: claims.find((c) => c.claim === claim)?.says,
        said,
      })),
      ...[...new Set(general)].map((said) => ({ said })),
    ]);
    setDone((was) => new Map([...was, ...settled.map((n) => [n, act] as const)]));
    // What went wrong is let go, to be read again. The rest stays chosen.
    setChosen((was) =>
      new Set([...was].filter((c) => !failed.has(c) && !settled.includes(c)))
    );
    if (failed.size > 0 || general.length > 0) reload();
    if (settled.length === 0) return;
    setNote("");
    toast.success(
      `${act === "approve" ? "Approved" : "Sent back"} ${
        count(settled.length, "claim")
      }`,
    );
    await onDecided();
  };

  const renderClaimDetail = (detail: ClaimDetail | undefined) => {
    if (detail) {
      return (
        <ClaimBody
          claim={detail}
          records={details!.records}
          known={known}
          onScan={onScan}
        />
      );
    }
    if (loading) return <Skeleton className="h-28" />;
    return (
      <p className="text-sm text-muted-foreground">
        Nothing is saved for this claim any more.
      </p>
    );
  };

  const list = (claims: Waiting[]) =>
    claims.map((c) => {
      const detail = details?.claims.get(c.claim);
      const decided = done.get(c.claim);
      const link = family.claims.get(c.claim);
      if (decided) {
        return (
          <li
            key={c.claim}
            className="flex items-center gap-2 rounded-lg border bg-card px-4 py-3 text-sm"
          >
            {decided === "approve"
              ? <CheckCheck aria-hidden className="size-4" />
              : <Undo2 aria-hidden className="size-4" />}
            <span>
              {decided === "approve" ? "Approved" : "Sent back"}: {c.says}
            </span>
          </li>
        );
      }
      return (
        <li
          key={c.claim}
          id={cardId(c.claim)}
          className={cn(
            "rounded-lg border bg-card p-4 text-card-foreground",
            chosen.has(c.claim) && "ring-2 ring-ring",
          )}
        >
          <div className="flex items-start gap-3">
            <Checkbox
              id={`choose-${c.claim}`}
              className="mt-1 size-5"
              checked={chosen.has(c.claim)}
              disabled={!detail || busy}
              onCheckedChange={(on) => choose(c.claim, on === true)}
            />
            <div className="min-w-0 flex-1">
              <label
                htmlFor={`choose-${c.claim}`}
                className="block cursor-pointer text-base leading-snug font-bold"
              >
                {c.says}
              </label>
              <p className="mt-0.5 flex flex-wrap items-baseline gap-x-3 text-sm">
                {link && <StateMark claim={link} />}
                <span>
                  Argued as <b>{c.confidence}</b>
                  {c.votes && `. Judges voted ${c.votes}`}
                </span>
              </p>
            </div>
          </div>
          <div className="mt-3 grid gap-3 sm:pl-8">
            {refused.has(c.claim) && (
              <Alert variant="destructive">
                <TriangleAlert />
                <AlertTitle>This one was refused</AlertTitle>
                <AlertDescription>
                  {refused.get(c.claim)}{" "}
                  Below is how it stands now.
                </AlertDescription>
              </Alert>
            )}
            {changed.has(c.claim) && !refused.has(c.claim) && (
              <Alert>
                <TriangleAlert />
                <AlertTitle>This changed while you were here</AlertTitle>
                <AlertDescription>
                  Below is how it stands now. Choose it again if you still agree.
                </AlertDescription>
              </Alert>
            )}
            {c.why.map((w) => (
              <p key={w} className="text-sm">
                <b>Why it came back:</b> {w}
              </p>
            ))}
            {renderClaimDetail(detail)}
          </div>
        </li>
      );
    });

  return (
    <div className="flex size-full flex-col">
      <div className="min-h-0 flex-1 overflow-auto">
        <div className="mx-auto grid max-w-4xl gap-4 p-3 pb-10 sm:p-6">
          <header className="flex flex-wrap items-end justify-between gap-2">
            <div>
              <h1 className="text-xl font-bold">
                {waiting.length === 0
                  ? "Nothing to review"
                  : `${count(waiting.length, "claim")} to review`}
              </h1>
            </div>
            {open.length > 1 && (
              <Button
                variant="outline"
                size="sm"
                disabled={busy}
                onClick={() =>
                  setChosen(
                    open.every((c) => chosen.has(c.claim))
                      ? new Set()
                      : new Set([...chosen, ...open.map((c) => c.claim)]),
                  )}
              >
                {open.every((c) => chosen.has(c.claim))
                  ? "Choose none"
                  : `Choose all ${open.length}`}
              </Button>
            )}
          </header>
          {error && (
            <Alert variant="destructive">
              <AlertTitle>The claims couldn't be loaded</AlertTitle>
              <AlertDescription>
                {error}
                <Button variant="outline" size="sm" onClick={reload}>
                  <RotateCcw /> Try again
                </Button>
              </AlertDescription>
            </Alert>
          )}
          {waiting.length === 0
            ? (
              <Empty className="border">
                <EmptyHeader>
                  <EmptyTitle>All caught up</EmptyTitle>
                  <EmptyDescription>
                    Claims come here when the judges disagree, or find them only
                    probable.
                  </EmptyDescription>
                </EmptyHeader>
              </Empty>
            )
            : <ul className="grid gap-4">{list(waiting)}</ul>}
          {view.onTrial.length > 0 && (
            <Fold
              title={`${count(view.onTrial.length, "claim")} still with the judges`}
            >
              <ul className="grid gap-1 text-sm">
                {view.onTrial.map((c) => (
                  <li key={c.claim}>
                    {c.says}{" "}
                    <span className="text-muted-foreground">
                      ({c.judged.join(", ")} voted)
                    </span>
                  </li>
                ))}
              </ul>
            </Fold>
          )}
          {byPanel.length > 0 && (
            <Fold
              title={`${count(byPanel.length, "claim")} the judges let in without you`}
              onOpen={() => setWithPanel(true)}
            >
              <p className="mb-3 text-sm text-muted-foreground">
                These are in the tree already. You can send one back.
              </p>
              <ul className="grid gap-4">{withPanel && list(byPanel)}</ul>
            </Fold>
          )}
        </div>
      </div>
      {problems.length > 0 && (
        <div
          role="alert"
          className="flex max-h-[40dvh] items-start gap-3 overflow-auto border-t-2 border-destructive bg-card px-3 py-3 text-sm sm:px-6"
        >
          <TriangleAlert
            aria-hidden
            className="mt-0.5 size-4 shrink-0 text-destructive"
          />
          <div className="grid min-w-0 flex-1 gap-1">
            <p className="font-bold">{failure}</p>
            {problems.map(({ claim, says, said }) => (
              <p key={`${claim} ${said}`}>
                {claim && (
                  <button
                    type="button"
                    className="cursor-pointer text-left font-semibold underline underline-offset-4"
                    onClick={() =>
                      document.getElementById(cardId(claim))
                        ?.scrollIntoView({ block: "start" })}
                  >
                    {says ?? claim}
                  </button>
                )}
                {claim && ": "}
                {said}
              </p>
            ))}
          </div>
          <Button
            variant="ghost"
            size="icon-sm"
            aria-label="Dismiss"
            onClick={() => setProblems([])}
          >
            <X />
          </Button>
        </div>
      )}
      {picked.length > 0 && (
        <div className="flex flex-wrap items-center gap-2 border-t bg-card px-3 py-3 sm:px-6">
          <span className="mr-auto text-sm font-semibold">
            {picked.length} chosen
            {app.local && (
              <span className="block font-normal text-muted-foreground">
                This dashboard can only look. Decide on the server's.
              </span>
            )}
            {panelPicked && (
              <span className="block font-normal text-muted-foreground">
                One is in the tree already, so these can only be sent back.
              </span>
            )}
          </span>
          <Button
            variant="outline"
            disabled={busy || app.local}
            onClick={() => ask("send_back")}
          >
            <Undo2 aria-hidden /> Send back
          </Button>
          <Button
            disabled={busy || app.local || panelPicked}
            onClick={() => ask("approve")}
          >
            <CheckCheck aria-hidden /> Approve
          </Button>
        </div>
      )}
      <AlertDialog
        open={pending !== null}
        onOpenChange={(now) => !now && !busy && setPending(null)}
      >
        {pending && (
          <AlertDialogContent className="max-h-[90dvh] overflow-auto">
            <AlertDialogHeader>
              <AlertDialogTitle>
                {pending.act === "approve" ? "Approve" : "Send back"}{" "}
                {count(pending.claims.length, "claim")}?
              </AlertDialogTitle>
              <AlertDialogDescription>
                {pending.act === "approve"
                  ? "They go into the tree as yours. If the evidence changes later, they come back here."
                  : "They leave the tree and this list. The judges can't put them back."}
              </AlertDialogDescription>
            </AlertDialogHeader>
            <ul className="max-h-48 list-disc overflow-auto pl-5 text-sm">
              {pending.claims.map((c) => (
                <li key={c.claim}>
                  {c.says}
                  {pending.act === "approve" && c.probable && " (as probable)"}
                </li>
              ))}
            </ul>
            <div className="grid gap-1.5">
              <Label htmlFor="note">Note (optional)</Label>
              <Textarea
                id="note"
                value={note}
                disabled={busy}
                onChange={(e: React.ChangeEvent<HTMLTextAreaElement>) =>
                  setNote(e.target.value)}
              />
            </div>
            <AlertDialogFooter>
              <AlertDialogCancel disabled={busy}>Cancel</AlertDialogCancel>
              {pending.act === "approve" &&
                pending.claims.some((c) => c.probable) &&
                pending.claims.every((c) => c.firsthand) && (
                <Button
                  variant="outline"
                  disabled={busy}
                  onClick={() => void decide(true)}
                >
                  I know {pending.claims.length > 1 ? "these" : "this"} firsthand
                </Button>
              )}
              <Button disabled={busy} onClick={() => void decide()}>
                {busy && <Spinner />}
                {pending.act === "approve" ? "Approve" : "Send back"}
              </Button>
            </AlertDialogFooter>
          </AlertDialogContent>
        )}
      </AlertDialog>
    </div>
  );
}

const cardId = (claim: string) => `claim-${claim}`;
