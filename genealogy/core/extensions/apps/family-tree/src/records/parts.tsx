import {
  Archive,
  BookOpenCheck,
  EyeOff,
  FileX2,
  type LucideIcon,
  Quote,
  ScanEye,
} from "lucide-react";
import { useAppLink } from "@swamp-club/app-sdk/react";
import type { LinkTo } from "../routes.ts";
import { type Family, nameOf } from "../tree/pedigree.ts";
import { dayText, upper, words } from "../ui/text.ts";
import { type FiledRecord, isCited, type ReadState } from "./list.ts";

const READ: Record<ReadState, [string, LucideIcon]> = {
  settled: ["Read and settled", BookOpenCheck],
  read: ["Read, not settled", ScanEye],
  unread: ["Not read yet", EyeOff],
  none: ["No scan", FileX2],
};

/** Whether anything rests on it, and whether anyone has read it. */
export function RecordMarks({ record }: { record: FiledRecord }) {
  const cited = isCited(record);
  const [read, ReadIcon] = READ[record.state];
  const Use = cited ? Quote : Archive;
  return (
    <span className="flex flex-wrap gap-x-3 gap-y-1 text-xs font-semibold">
      <span
        className="inline-flex items-center gap-1"
        style={{
          color: cited ? "var(--swamp-success)" : "var(--swamp-cancelled)",
        }}
      >
        <Use aria-hidden className="size-3.5" />
        {cited ? "Cited" : "On file, not cited"}
      </span>
      <span className="inline-flex items-center gap-1 text-muted-foreground">
        <ReadIcon aria-hidden className="size-3.5" /> {read}
      </span>
    </span>
  );
}

export const aboutText = (r: FiledRecord) =>
  [upper(words(r.form)), r.date, r.site, `added ${dayText(r.added)}`]
    .filter(Boolean).join(", ");

/** A link to someone's page, or just the ID when nobody on file has it. */
export function PersonName(
  { family, linkTo, person }: {
    family: Family;
    linkTo: LinkTo;
    person: string;
  },
) {
  const link = useAppLink(linkTo({ page: "tree", person }));
  if (!family.people.has(person)) return <code>{person}</code>;
  return (
    <a
      {...link}
      className="cursor-pointer font-semibold text-primary underline underline-offset-4"
    >
      {nameOf(family, person)}
    </a>
  );
}

/** How sure "may be about" is: somebody said so, or it was read in the note. */
export const howKnown = ({ mayBe }: FiledRecord) =>
  mayBe.from === "said"
    ? `Suggested by ${mayBe.by || "whoever filed it"}`
    : "Guessed from its note";
