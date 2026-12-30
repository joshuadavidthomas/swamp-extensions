import { type Claim, peopleIn } from "./claim_rules.ts";
import { describe, type File, nameOf } from "./file.ts";
import { isCompletedSearchStatus, pastSearches, soundex } from "./history.ts";
import { Likely } from "./leads.ts";
import type { Citation } from "./record_rules.ts";
import { beforeProven } from "./panel.ts";
import {
  all,
  type JsonRecord,
  type JsonValue,
  one,
  type StoredRecord,
} from "./runtime.ts";
import { BUILTIN_PLACES } from "./site_registry.ts";

export type Around = {
  questions: StoredRecord[];
  searches: StoredRecord[];
  verdicts: StoredRecord[];
};
/** Most of each kind of thing to list. What is left out is always counted. */
const MOST = 40;

/** First and last word of a name, without "of Barren County" or "(unknown)". */
function firstAndLast(name: string) {
  const words = name.split(/,|\(| of /)[0].match(/\p{L}[\p{L}'’]+/gu) ?? [];
  return words.length > 1 ? [words[0], words.at(-1)!] : null;
}
/** Old spellings differ, but nearly always start and sound the same. */
const alike = (a: string, b: string, letters: number) =>
  a.slice(0, letters).toLowerCase() === b.slice(0, letters).toLowerCase() &&
  soundex(a) === soundex(b);

/** The words around the first place a text names one of these, or null. */
export function mention(text: string, names: string[]): string | null {
  const words = [...text.matchAll(/\p{L}[\p{L}'’]*/gu)];
  for (const name of names) {
    const [given, surname] = firstAndLast(name) ?? [];
    if (!given || !surname) continue;
    const found = words.find((w, i) =>
      /^\p{Lu}/u.test(w[0]) && alike(w[0], given, 2) &&
      // "Low, Ann" as well as "Ann B. Low", but not "John Low and Ann Reed".
      [words[i - 1], ...words.slice(i + 1, i + 4)].some((o) =>
        o && /^\p{Lu}/u.test(o[0]) && alike(o[0], surname, 1)
      )
    );
    if (!found) continue;
    return text.slice(Math.max(0, found.index - 60), found.index + 120)
      .replace(/\s+/g, " ").trim();
  }
  return null;
}

export function peopleOf(claim: Claim): string[] {
  return peopleIn(claim.statement);
}
const namesOf = (file: File, person: string) => [
  nameOf(file, person),
  ...(file.people.get(person)?.profile?.variants ?? []),
];

/** Records nobody cited that seem to name either person, likeliest first. */
export function uncited(file: File, claim: Claim) {
  const cited = new Set(claim.evidence.map((e) => e.record));
  const people = peopleOf(claim).map((p) => namesOf(file, p));
  return [...file.recordFiles].flatMap(([record, rec]) => {
    if (cited.has(record) || !rec.citation) return [];
    const { title, note = "", form } = rec.citation;
    const listed = rec.names.map((n) => `${n.name} (${n.role})`);
    const read = rec.settlement?.text ??
      rec.readings.map((r) => r.text).join("\n");
    const fields = [
      { field: "names", rank: 0, text: listed.join("; ") },
      { field: "title", rank: 1, text: title },
      { field: "note", rank: 2, text: note },
      { field: "reading", rank: 3, text: read },
    ] as const;
    const found = people.map((names) =>
      fields.flatMap(({ field, rank, text }) => {
        const words = mention(text, names);
        return words ? [{ field, rank, words }] : [];
      })[0]
    );
    const hits = found.filter((f) => f !== undefined);
    if (hits.length === 0) return [];
    const said = [
      ...new Set(hits.filter((h) => h.field !== "title").map((h) => h.words)),
    ].join(" / ");
    const matches = hits.length;
    const bestRank = Math.min(...hits.map((h) => h.rank));
    return [{ record, title, form, said, matches, bestRank }];
  })
    .sort((a, b) => b.matches - a.matches || a.bestRank - b.bestRank)
    .map(({ record, title, form, said }) => ({ record, title, form, said }));
}

const line = (text: JsonValue | undefined) =>
  String(text ?? "").replace(/\s+/g, " ").trim();
const some = (items: string[], none = "None.", left = "") =>
  items.length === 0 ? none : [
    ...items.slice(0, MOST).map((i) => `- ${i}`),
    ...(items.length > MOST
      ? [`- **${items.length - MOST} more not shown.** ${left}`]
      : []),
  ].join("\n");

/** Questions that ask about these people, or offer this claim as an answer. */
export function questionsAbout(claim: Claim, questions: StoredRecord[]) {
  const people = peopleOf(claim);
  const about = (id?: string) => !!id && people.includes(id);
  return [...new Set(questions.map((d) => d.modelName))]
    .map((q) => ({
      question: q,
      data: questions.filter((d) => d.modelName === q),
    })).filter(({ data }) => {
      const q = one(data, "question");
      return ((q?.about ?? []) as string[]).some(about) ||
        all(data, "candidate").some((c) =>
          c.claim === claim.name || about(String(c.who))
        );
    });
}

/** Saved searches that touch anyone in the claim, newest first. */
export function searchesFor(
  file: File,
  claim: Claim,
  { searches, verdicts }: Pick<Around, "searches" | "verdicts">,
) {
  const tried = new Map(
    peopleOf(claim).flatMap((p) => {
      const [first, ...spellings] = namesOf(file, p).map((n) =>
        n.split(/,|\(| of /)[0].trim()
      );
      return pastSearches({ name: first, spellings }, searches, verdicts);
    }).map((s) => [`${s.site} ${JSON.stringify(s.fields)} ${s.at}`, s]),
  );
  return [...tried.values()].sort((a, b) => b.at.localeCompare(a.at));
}

/** Nobody has completed a search for anyone in it. The living aren't searched for. */
export const neverSearched = (
  file: File,
  claim: Claim,
  around: Pick<Around, "searches" | "verdicts">,
): boolean =>
  !peopleOf(claim).some((p) =>
    file.people.get(p)?.profile?.status === "living"
  ) &&
  !searchesFor(file, claim, around).some((s) =>
    s.spelling === "same" && isCompletedSearchStatus(s.status)
  );

function renderHeaderAndCase(
  file: File,
  claim: File["claims"][number],
  name: string,
  gaps: string[],
  forJudge: boolean,
): string[] {
  const out: string[] = [
    `# ${describe(file, claim.statement)}`,
    forJudge
      ? `Claim \`${name}\`. Other judges' views are left out, so that yours is your own.`
      : `Claim \`${name}\`. Status: **${claim.status}**.`,
  ];
  if (claim.why.length > 0 && !forJudge) {
    out.push(`What stands in the way:\n${some(claim.why)}`);
  }
  if (gaps.length > 0) {
    out.push(`**This can't be called proven yet.**\n${some(gaps)}`);
  }
  out.push(`Why it was suggested: ${claim.reason}`);
  if (claim.ruling && !forJudge) {
    out.push(
      [
        `**The judges** (${
          claim.ruling.judges.join(", ")
        }): ${claim.ruling.outcome}, ${claim.ruling.votes}. ${claim.ruling.note}`,
        ...claim.ruling.dissent.map((d) => `**Disagreed:** ${d}`),
      ].join("\n\n"),
    );
  }
  if (claim.case && !forJudge) {
    const rivals = claim.case.rivals.map((r) =>
      `${r.who}: ${
        r.ruledOutBy ? `ruled out by ${r.ruledOutBy}` : "still possible"
      }`
    );
    out.push(
      [
        `**The case**, by ${claim.case.by}: ${claim.case.confidence}. ${claim.case.argument}`,
        `Searched: ${claim.case.searched || "not said"}`,
        `Rivals:\n${some(rivals)}`,
        `Not read: ${claim.case.unread.join("; ") || "nothing listed"}`,
      ].join("\n\n"),
    );
  }
  if (claim.decision && (!forJudge || claim.decision.from === "owner")) {
    out.push(
      `**Last decision**, by the ${claim.decision.from}: ${
        claim.decision.decision.replace("_", " ")
      } on ${claim.decision.at}. ${claim.decision.reason}`.trim(),
    );
  }
  return out;
}

function renderPeopleSection(file: File, people: string[]): string[] {
  return [
    "## The people",
    ...people.map((p) => {
      const profile = file.people.get(p)?.profile;
      return profile?.status === "living"
        ? `**${nameOf(file, p)}** (\`${p}\`) is living.`
        : `**${nameOf(file, p)}** (\`${p}\`). ${
          line(profile?.story) || "Nothing written."
        }`;
    }),
  ];
}

function formatCitationLine(c: Citation | null): string {
  if (!c) return "This record is not on file.";
  const parts = [
    c.form,
    c.date?.raw,
    c.place?.raw,
    c.repository,
    c.locator,
    c.url,
    c.note,
  ].filter(Boolean).join(". ");
  const extras = [
    c.copyOf ? ` A copy of \`${c.copyOf}\`.` : "",
    c.partOf ? ` Another page of \`${c.partOf}\`.` : "",
    c.part ? ` The readers were asked for: ${c.part}.` : "",
  ].join("");
  return `**${c.title}.** ${parts}${extras}`;
}

function renderEvidenceItem(
  file: File,
  e: Claim["evidence"][number],
  scans: Map<string, string[]>,
): string {
  const rec = file.recordFiles.get(e.record);
  const c = rec?.citation ?? null;
  const dispute = one(file.recordData.get(e.record), "dispute");
  const settled = rec?.settlement ?? null;
  const readings = rec?.readings ?? [];
  const weightLine = [
    `Marked ${e.direct ? "direct" : "indirect"}, from someone ${
      e.informed ? "" : "not known to be "
    }likely to know.`,
    e.informant ? ` Who that was: ${e.informant}` : "",
    e.knewThem ? " Marked as having known these people personally." : "",
    e.answer ? ` Answer to it: ${e.answer}` : "",
  ].join("");
  return [
    `### ${e.record}: ${e.effect}`,
    `What the claim says it says: ${e.says}`,
    weightLine,
    formatCitationLine(c),
    `State: ${file.records.get(e.record)?.problem ?? "read and compared"}`,
    `Scans to open: ${scans.get(e.record)?.join(", ") || "none"}`,
    dispute ? `**Disputed** by ${dispute.by}: ${dispute.reason}` : "",
    settled
      ? `**Settled reading**, by ${settled.by}. How they differed: ${settled.differences}\n\n${
        quote(settled.text)
      }`
      : "",
    ...readings.map((r) =>
      `**${r.reader}** (${r.blind ? "blind" : "not blind"}${
        r.sealed === false ? ", told not to look elsewhere but able to" : ""
      }${r.hard ? ", found it hard" : ""})\n\n${quote(r.text)}\n\nUnclear: ${
        r.unclear.join("; ") || "nothing"
      }`
    ),
  ].filter(Boolean).join("\n\n");
}

function renderSearchSection(
  file: File,
  people: string[],
  searched: ReturnType<typeof searchesFor>,
  places: string[],
): string[] {
  const sites = new Set(searched.map((s) => s.site));
  const heading = places.length > 0
    ? `Searches for these names, newest first. ${
      places.filter((s) => !sites.has(s)).join(", ") || "No site"
    } not searched for them.`
    : "Searches for these names, newest first.";
  const formattedSearches = searched.map((s) => {
    const filterList = Object.entries(s.fields)
      .map(([k, v]) => `${k} ${v}`).join(", ");
    const gapNote = s.gaps.length > 0
      ? ` Left out: ${s.gaps.map((g) => line(g).slice(0, 90)).join("; ")}.`
      : "";
    return `${s.at.slice(0, 10)} ${s.site}: ${filterList}. ${
      s.results ?? "?"
    } results, ${s.ours} marked ours, ${s.notOurs} not ours.${
      s.spelling === "similar" ? " Only a similar name." : ""
    }${gapNote}`;
  });
  const treeChecks = people.flatMap((p) =>
    (file.people.get(p)?.treeChecks ?? []).map((t) =>
      `${nameOf(file, p)}, ${t.site}, ${t.at.slice(0, 10)}: ${t.looked}. ${
        line(t.result)
      }`
    )
  );
  return [
    "## What has been tried",
    heading,
    some(formattedSearches, "None saved.", "Ask `search-history find`."),
    "Public trees looked at (clues only):",
    some(treeChecks, "None saved."),
  ];
}

function renderQuestionSection(
  question: string,
  data: StoredRecord[],
): string[] {
  const q = one(data, "question");
  const promise = (l: JsonRecord) =>
    Likely.options.indexOf(Likely.parse(l.promise ?? "medium"));
  const closedLast = (a: JsonRecord, b: JsonRecord) =>
    (a.outcome ? 1 : 0) - (b.outcome ? 1 : 0);
  const leads = all(data, "lead").sort((a, b) =>
    closedLast(a, b) || promise(a) - promise(b)
  );
  const toGet = all(data, "toGet").sort(closedLast);
  return [
    `### Question \`${question}\`: ${q?.asks} (${q?.status})`,
    q?.note ? line(q.note) : "",
    "Leads:",
    some(
      leads.map((l) =>
        `${l.outcome ? "Closed" : `**Open, ${l.promise ?? "medium"}**`}: ${
          line(l.what)
        }${l.outcome ? ` → ${line(l.outcome)}` : ""}`
      ),
    ),
    "Records wanted:",
    some(
      toGet.map((t) =>
        `${t.outcome ? "Closed" : `**Open, ${t.access}**`}: ${line(t.what)} (${
          line(t.where)
        })${t.outcome ? ` → ${line(t.outcome)}` : ""}`
      ),
    ),
    "Candidates:",
    some(
      all(data, "candidate").map((c) => `${line(c.who)}: ${line(c.note)}`),
    ),
  ];
}

/** Open free/browser-accessible `to_get` items ready to fetch now across related questions. */
export function openOnlineToGet(
  asked: ReturnType<typeof questionsAbout>,
  at: string,
): string[] {
  return asked.flatMap(({ question, data }) =>
    all(data, "toGet")
      .filter((t) =>
        !t.outcome &&
        (t.access === "open" || t.access === "browser") &&
        String(t.retryAfter ?? "") <= at
      )
      .map((t) =>
        `${line(t.what)} (${line(t.where)}, ${t.access} on ${question})`
      )
  );
}

/** Everything needed to judge a claim, as one page to read. */
export function packet(
  file: File,
  name: string,
  { questions, searches, verdicts }: Around,
  scans: Map<string, string[]> = new Map(),
  forJudge = false,
  places: string[] = BUILTIN_PLACES,
): string {
  const claim = file.claims.find((c) => c.name === name);
  if (!claim) throw new Error(`There is no claim called ${name}.`);
  const people = peopleOf(claim);
  const others = file.claims.filter((c) =>
    c.name !== name &&
    peopleIn(c.statement).some((id) => people.includes(id))
  );
  const rival = (c: Claim) =>
    c.statement.kind === claim.statement.kind &&
    c.statement.subject === claim.statement.subject;
  const asked = questionsAbout(claim, questions);
  const searched = searchesFor(file, claim, { searches, verdicts });
  const mentions = uncited(file, claim);
  const onlineToGet = openOnlineToGet(asked, new Date().toISOString());
  const gaps = claim.status === "signed_off" ? [] : beforeProven(
    claim,
    neverSearched(file, claim, { searches, verdicts }),
    onlineToGet,
  );

  return [
    ...renderHeaderAndCase(file, claim, name, gaps, forJudge),
    ...renderPeopleSection(file, people),
    "## Evidence cited",
    claim.evidence.length === 0 ? "None." : "",
    ...claim.evidence.map((e) => renderEvidenceItem(file, e, scans)),
    "## On file but not cited",
    "Records that seem to name either person. The name may belong to somebody else.",
    some(
      mentions.map((m) =>
        `\`${m.record}\` (${m.form}): ${line(m.title)}.${
          m.said ? ` “${m.said}”` : ""
        }`
      ),
      "None found by name.",
      "Look for them with `swamp data query`.",
    ),
    "Other claims about them:",
    some(
      others.toSorted((a, b) => boolFlag(rival(b)) - boolFlag(rival(a))).map(
        (c) =>
          `${rival(c) ? "**Rival.** " : ""}\`${c.name}\` (${c.status}): ${
            describe(file, c.statement)
          }`,
      ),
    ),
    ...renderSearchSection(file, people, searched, places),
    ...asked.flatMap(({ question, data }) =>
      renderQuestionSection(question, data)
    ),
  ].filter(Boolean).join("\n\n") + "\n";
}

const boolFlag = (value: boolean) => (value ? 1 : 0);

const quote = (text: string) =>
  text.trim().split("\n").map((l) => `> ${l}`).join("\n");
