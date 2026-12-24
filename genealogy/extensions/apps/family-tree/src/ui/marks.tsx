import {
  BadgeCheck,
  CircleDashed,
  Flame,
  Hand,
  type LucideIcon,
  Scale,
  Snowflake,
  Sun,
  TrendingUp,
} from "lucide-react";
import { cn } from "@swamp-club/ui";
import type { DeadEnd, Rank, ViewClaim } from "../data/view.ts";
import { type LinkState, linkNote, linkState } from "../tree/pedigree.ts";

type Look = {
  label: string;
  means: string;
  Icon: LucideIcon;
  color: string;
  /** SVG line for the link, so that it can be told apart without colour. */
  width: number;
  dash?: string;
  border: string;
};

export const STATES: Record<LinkState, Look> = {
  owner: {
    label: "Approved",
    means: "Approved by the owner, and settled",
    Icon: BadgeCheck,
    color: "var(--swamp-success)",
    width: 3.5,
    border: "solid",
  },
  judges: {
    label: "Judges",
    means: "The judges all found it proven. The owner hasn't signed it",
    Icon: Scale,
    color: "var(--swamp-info)",
    width: 1.75,
    border: "solid",
  },
  probable: {
    label: "Probable",
    means: "More likely than not. Not settled",
    Icon: TrendingUp,
    color: "var(--swamp-warning)",
    width: 2,
    dash: "9 6",
    border: "dashed",
  },
  draft: {
    label: "Draft",
    means: "Suggested, and not proven",
    Icon: CircleDashed,
    color: "var(--swamp-cancelled)",
    width: 2,
    dash: "2 6",
    border: "dotted",
  },
};

export const RANKS: Record<Rank, Pick<Look, "label" | "means" | "Icon" | "color">> = {
  hot: {
    label: "Hot",
    means: "A parent is missing, and there is something good to try next",
    Icon: Flame,
    color: "var(--swamp-danger)",
  },
  warm: {
    label: "Warm",
    means: "A parent is missing, and it is worth another look",
    Icon: Sun,
    color: "var(--swamp-warning)",
  },
  needs_owner: {
    label: "Needs the owner",
    means: "A parent is missing, and only the owner can take the next step",
    Icon: Hand,
    color: "var(--swamp-running)",
  },
  cold: {
    label: "Cold",
    means: "A parent is missing, and nothing sensible is left to try",
    Icon: Snowflake,
    color: "var(--swamp-cancelled)",
  },
};

function Mark(
  { Icon, color, children, className, title }: {
    Icon: LucideIcon;
    color: string;
    children: React.ReactNode;
    className?: string;
    title?: string;
  },
) {
  return (
    <span
      title={title}
      className={cn("inline-flex items-baseline gap-1 text-xs font-semibold", className)}
      style={{ color }}
    >
      <Icon aria-hidden className="size-3.5 shrink-0 self-center" />
      <span className="min-w-0">{children}</span>
    </span>
  );
}

/** A link's state in words, with who approved a probable one or why it waits. */
export function StateMark(
  { claim, className }: { claim: ViewClaim; className?: string },
) {
  const { Icon, color, means } = STATES[linkState(claim)];
  return (
    <Mark Icon={Icon} color={color} title={means} className={className}>
      {stateWords(claim)}
    </Mark>
  );
}

export function stateWords(claim: ViewClaim): string {
  if (claim.status === "set_aside") return "Set aside";
  const state = linkState(claim);
  const note = linkNote(claim);
  const label = {
    owner: "Approved",
    judges: "Let in by the judges",
    probable: "Probable",
    draft: "Draft",
  }[state];
  return note ? `${label}, ${note}` : label;
}

export function DeadEndMark(
  { deadEnd, className, short }: {
    deadEnd: DeadEnd;
    className?: string;
    short?: boolean;
  },
) {
  const { Icon, color, label, means } = RANKS[deadEnd.rank];
  return (
    <Mark
      Icon={Icon}
      color={color}
      className={className}
      title={`${means}. ${deadEnd.why}`}
    >
      {short ? label : `Dead end: ${label.toLowerCase()}`}
    </Mark>
  );
}

export function Legend() {
  return (
    <div className="grid gap-4 text-sm">
      <section className="grid gap-2">
        <h3 className="font-semibold">Links to a parent</h3>
        {(Object.keys(STATES) as LinkState[]).map((state) => {
          const { Icon, color, means, width, dash } = STATES[state];
          return (
            <div key={state} className="flex items-start gap-2">
              <svg width="36" height="20" aria-hidden className="shrink-0">
                <line
                  x1="2"
                  x2="34"
                  y1="10"
                  y2="10"
                  stroke={color}
                  strokeWidth={width}
                  strokeDasharray={dash}
                  strokeLinecap="round"
                />
              </svg>
              <Icon aria-hidden className="mt-0.5 size-4 shrink-0" style={{ color }} />
              <span>
                <b className="font-semibold">
                  {state === "judges" ? "Let in by the judges" : STATES[state].label}
                </b>. {means}.
              </span>
            </div>
          );
        })}
      </section>
      <section className="grid gap-2">
        <h3 className="font-semibold">Dead ends</h3>
        {(Object.keys(RANKS) as Rank[]).map((rank) => {
          const { Icon, color, means, label } = RANKS[rank];
          return (
            <div key={rank} className="flex items-start gap-2">
              <Icon aria-hidden className="mt-0.5 size-4 shrink-0" style={{ color }} />
              <span>
                <b className="font-semibold">{label}</b>. {means}.
              </span>
            </div>
          );
        })}
      </section>
    </div>
  );
}
