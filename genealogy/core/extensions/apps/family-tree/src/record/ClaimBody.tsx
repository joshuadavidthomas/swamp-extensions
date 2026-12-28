import { Minus, Plus } from "lucide-react";
import type { ClaimDetail, RecordDetail, Verdict } from "../data/stored.ts";
import type { ViewRecord } from "../data/view.ts";
import type { Showing } from "../scan/ScanViewer.tsx";
import { Fold } from "../ui/Fold.tsx";
import { count, upper } from "../ui/text.ts";
import { RecordBody } from "./RecordBody.tsx";

/** The argument, what the judges said, and everything it rests on. */
export function ClaimBody(
  { claim, records, known, onScan }: {
    claim: ClaimDetail;
    records: Map<string, RecordDetail>;
    known: Map<string, ViewRecord>;
    onScan: (showing: Showing) => void;
  },
) {
  const { case: made, verdicts, ruling, evidence, reason, suggestedBy } = claim;
  // When the judges settle a claim, their own words become its argument.
  const judged = made !== null &&
    verdicts.some((v) => made.argument.includes(v.argument));
  const against = evidence.filter((e) => e.effect === "contradicts");
  const rest = evidence.filter((e) => e.effect !== "contradicts");
  return (
    <div className="grid gap-3 text-sm">
      {made
        ? (
          <div className="grid gap-1.5 empty:hidden">
            {!judged && (
              <p className="leading-relaxed whitespace-pre-wrap">
                {made.argument}
              </p>
            )}
            {made.rivals?.map((r) => (
              <p key={r.who}>
                <b>Could it be someone else?</b> {r.who}:{" "}
                {r.ruledOutBy || "still possible"}
              </p>
            ))}
            {made.unread && made.unread.length > 0 && (
              <p>
                <b>Not read yet:</b> {made.unread.join("; ")}
              </p>
            )}
            {made.searched && !judged && (
              <p className="whitespace-pre-wrap text-muted-foreground">
                Searched: {made.searched}
              </p>
            )}
          </div>
        )
        : (
          <p className="text-muted-foreground">
            Nobody has argued this yet. {upper(suggestedBy || "someone")}{" "}
            suggested it: {reason}
          </p>
        )}
      {ruling?.note && <p>{ruling.note}</p>}
      {verdicts.length > 0 && (
        <div className="grid gap-2">
          <h4 className="font-semibold">
            Judges{ruling && ` (${ruling.votes})`}
          </h4>
          {verdicts.map((v) => <VerdictView key={v.model} verdict={v} open={judged} />)}
        </div>
      )}
      <div className="grid gap-3">
        <h4 className="font-semibold">
          {evidence.length === 0
            ? "No evidence is cited"
            : `Rests on ${count(evidence.length, "record")}`}
          {against.length > 0 && `, ${against.length} against`}
        </h4>
        {[...against, ...rest].map((e) => {
          const speaks = e.effect === "supports";
          const Icon = speaks ? Plus : Minus;
          return (
            <div key={e.record} className="grid gap-2 border-t pt-3">
              <p className="flex items-start gap-1.5">
                <Icon
                  aria-hidden
                  className="mt-0.5 size-4 shrink-0"
                  style={{
                    color: speaks
                      ? "var(--swamp-success)"
                      : "var(--swamp-danger)",
                  }}
                />
                <span>
                  <b>{speaks ? "For" : "Against"}:</b> {e.says}{" "}
                  <span className="text-muted-foreground">
                    ({e.direct ? "says so outright" : "indirect"}
                    {e.informed
                      ? `, by ${e.informant ?? "someone likely to know"}`
                      : ""})
                  </span>
                  {e.answer && (
                    <span className="block">
                      <b>Answer:</b> {e.answer}
                    </span>
                  )}
                </span>
              </p>
              <RecordBody
                name={e.record}
                record={records.get(e.record)}
                problem={known.get(e.record)?.problem}
                onScan={onScan}
              />
            </div>
          );
        })}
      </div>
    </div>
  );
}

function VerdictView(
  { verdict: v, open }: { verdict: Verdict; open: boolean },
) {
  return (
    <div className="rounded-md border px-3 py-2">
      <p>
        <b>{v.model}</b> said <b>{v.vote === "reject" ? "no" : v.vote}</b>.
      </p>
      <p>
        <span className="text-muted-foreground">Weakest point:</span>{" "}
        {v.weakestPoint}
      </p>
      {open
        ? (
          <div className="mt-1 grid gap-1">
            <p className="leading-relaxed whitespace-pre-wrap">{v.argument}</p>
            {v.searched && (
              <p className="text-muted-foreground">Searched: {v.searched}</p>
            )}
          </div>
        )
        : (
          <Fold title="Why">
            <p className="leading-relaxed whitespace-pre-wrap">{v.argument}</p>
          </Fold>
        )}
    </div>
  );
}
