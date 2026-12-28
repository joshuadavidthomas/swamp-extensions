import { useState } from "react";
import { BadgeCheck } from "lucide-react";
import { useSwamp } from "@swamp-club/app-sdk/react";
import {
  AlertDialog,
  AlertDialogCancel,
  AlertDialogContent,
  AlertDialogDescription,
  AlertDialogFooter,
  AlertDialogHeader,
  AlertDialogTitle,
  Button,
  Spinner,
  toast,
} from "@swamp-club/ui";
import type { useMethods } from "../data/hooks.ts";
import type { ViewClaim } from "../data/view.ts";
import { linkState } from "../tree/pedigree.ts";
import { type Basis, readRefusal } from "./seen.ts";

export type Deciding = {
  signOff: ReturnType<typeof useMethods>["signOff"];
  onDecided: () => Promise<void>;
};

/** Settles one claim where it is shown. Nothing to press once it's approved. */
export function ApproveLink(
  { claim, seen, signOff, onDecided }: Deciding & {
    claim: ViewClaim;
    /** The claim as this page shows it. Undefined until it has loaded. */
    seen: Basis | undefined;
  },
) {
  const { app } = useSwamp();
  /** Taken when the question was asked, so nothing can slip in under it. */
  const [asked, setAsked] = useState<Basis | null>(null);
  const [busy, setBusy] = useState(false);
  const [problem, setProblem] = useState("");
  const ready = claim.status === "ready";
  const firsthand = claim.firsthand === true;
  if (linkState(claim) === "owner" || claim.status === "set_aside") return null;
  // An old draft has to be proven from records first.
  if (!ready && !firsthand) return null;

  const approve = async (knows: boolean) => {
    setBusy(true);
    setProblem("");
    try {
      await signOff("approve", {
        claims: [claim.claim],
        firsthand: knows,
        seen: { [claim.claim]: asked },
      });
    } catch (reason) {
      const message = reason instanceof Error ? reason.message : String(reason);
      const { byClaim, rest } = readRefusal(message, [claim.claim]);
      setProblem([...byClaim.values(), ...rest].join(" "));
      setBusy(false);
      return;
    }
    toast.success(`Approved: ${claim.says}`);
    // The button goes when the rebuilt tree arrives.
    setAsked(null);
    await onDecided();
    setBusy(false);
  };

  return (
    <>
      <Button
        variant="outline"
        size="sm"
        disabled={!seen || busy || app.local}
        aria-label={`${
          ready ? "Approve" : "I know this firsthand"
        }: ${claim.says}`}
        onClick={() => {
          setProblem("");
          setAsked(seen ?? null);
        }}
      >
        {busy ? <Spinner /> : <BadgeCheck aria-hidden />}{" "}
        {ready ? "Approve" : "I know this firsthand"}
      </Button>
      <AlertDialog
        open={asked !== null}
        onOpenChange={(now) => !now && !busy && setAsked(null)}
      >
        <AlertDialogContent>
          <AlertDialogHeader>
            <AlertDialogTitle>{claim.says}?</AlertDialogTitle>
            <AlertDialogDescription>
              {ready &&
                `It goes into the tree as ${claim.confidence}. `}
              {firsthand &&
                "Firsthand means you know it from your own life, not from being told. That settles it, unless new evidence speaks against it."}
            </AlertDialogDescription>
          </AlertDialogHeader>
          {problem && (
            <p role="alert" className="text-sm text-destructive">{problem}</p>
          )}
          <AlertDialogFooter>
            <AlertDialogCancel disabled={busy}>Cancel</AlertDialogCancel>
            {firsthand && (
              <Button
                variant={ready ? "outline" : "default"}
                disabled={busy}
                onClick={() => void approve(true)}
              >
                I know this firsthand
              </Button>
            )}
            {ready && (
              <Button disabled={busy} onClick={() => void approve(false)}>
                Approve
              </Button>
            )}
          </AlertDialogFooter>
        </AlertDialogContent>
      </AlertDialog>
    </>
  );
}
