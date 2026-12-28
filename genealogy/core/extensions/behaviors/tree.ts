// swamp-quality-ignore testing-completeness
import { z } from "npm:zod@4";
import {
  all,
  type Context,
  KEEP_EVERYTHING,
  keepAttributes,
  now,
  one,
} from "../../../_shared/runtime.ts";
import { isLiving } from "../../../_shared/domain/person_status.ts";
import { Confidence, confidenceOf } from "../../../_shared/claim_rules.ts";
import {
  Rank,
  rankLeaf,
  RECHECK_DAYS,
  type Work,
  workLeft,
} from "../../../_shared/leads.ts";
import {
  describe,
  type File,
  identities,
  type JudgedClaim,
  loadFile,
  nameOf,
  Review,
  reviewLists,
} from "../../../_shared/file.ts";
import { eventsOf, inOrder, titleOf } from "../../../_shared/domain/events.ts";
import { buildView, View } from "../../../_shared/view.ts";

const GlobalArgs = z.object({
  proband: z.string().describe(
    "Person behavior the tree starts from, unless told otherwise",
  ),
  probands: z.array(z.string()).default([]).describe(
    "Other people whose ancestors are researched too, such as a wife or a cousin",
  ),
  recheckDays: z.number().int().positive().default(RECHECK_DAYS).describe(
    "How long a dead end can sit before public trees are checked again",
  ),
});
type GlobalArgs = z.infer<typeof GlobalArgs>;

const Role = z.enum(["father", "mother"]);
const Position = z.object({
  number: z.string().describe("Ahnentafel number: father 2n, mother 2n+1"),
  person: z.string(),
  name: z.string(),
  via: z.string().nullable().describe("Claim that puts them here"),
  confidence: Confidence.nullable(),
  approvedBy: z.enum(["owner", "panel"]).nullable().default(null).describe(
    "panel: the judges all found it proven, and the owner hasn't signed it",
  ),
});
const Tree = z.object({
  proband: z.string(),
  probands: z.array(z.string()).default([]).describe(
    "Everyone whose ancestors are researched, the proband first",
  ),
  positions: z.array(Position).describe(
    "The proband's ancestors, approved all the way down by the owner or the judges",
  ),
  drafts: z.array(Position.extend({ status: z.string() })).describe(
    "Where people would go in the proband's tree if every open claim were signed off",
  ),
  ...Review.shape,
  deadEnds: z.array(z.object({
    person: z.string(),
    name: z.string(),
    roots: z.array(z.string()).default([]).describe(
      "Which of the probands they are an ancestor of, or are",
    ),
    number: z.string().describe(
      "Nearest place in the tree of the first of those roots",
    ),
    signedOff: z.boolean().describe("False: drafts hold them in the tree"),
    missing: z.array(Role).describe("Parents nobody has even suggested"),
    rank: Rank,
    why: z.string(),
    questions: z.array(z.string()),
    investigating: z.boolean(),
    lastTreeCheck: z.string().nullable(),
    treeCheckDue: z.boolean(),
  })).describe("People with a parent missing, most worthwhile first"),
  at: z.string(),
});
type Tree = z.infer<typeof Tree>;

const MS_PER_DAY = 24 * 60 * 60 * 1000;

function compareBigInt(a: bigint, b: bigint): -1 | 0 | 1 {
  if (a < b) return -1;
  if (a > b) return 1;
  return 0;
}

const latestString = (values: string[]): string | null =>
  values.length === 0
    ? null
    : values.reduce((best, value) => (value > best ? value : best));

const generationOf = (ahnentafel: bigint): number =>
  ahnentafel.toString(2).length;

type Link = {
  child: string;
  parent: string;
  role: z.infer<typeof Role>;
  claim: JudgedClaim;
};

/** Compute the family tree, drafts, review lists, and dead ends from loaded repository data. */
export function buildTree(
  file: File,
  { proband, probands, recheckDays }: GlobalArgs,
  at: string,
  work: Work[] = [],
): Tree {
  if (!file.people.has(proband)) {
    throw new Error(`Nobody on file is called ${proband}. Set proband.`);
  }
  const unknown = probands.filter((id) => !file.people.has(id));
  if (unknown.length > 0) {
    throw new Error(
      `Nobody on file is called ${unknown.join(" or ")}. Correct probands.`,
    );
  }
  const root = identities(file.claims);
  // Two IDs for one person are one root, under the first of them.
  const starts = [proband, ...probands].filter((id, i, ids) =>
    ids.findIndex((other) => root(other) === root(id)) === i
  );
  const links = file.claims.flatMap((claim): Link[] => {
    const { kind, subject, object } = claim.statement;
    const role = Role.safeParse(kind);
    if (!role.success || claim.status === "set_aside") return [];
    return [{
      child: root(subject),
      parent: root(object!),
      role: role.data,
      claim,
    }];
  });
  const signed = links.filter((l) => l.claim.status === "signed_off");

  type Place = { n: bigint; person: string; via?: Link; line: string[] };
  const walk = (
    use: Link[],
    start: string,
    allowCycles: boolean,
  ): Place[] => {
    const places: Place[] = [{ n: 1n, person: root(start), line: [] }];
    for (let i = 0; i < places.length; i++) {
      const { n, person, line } = places[i];
      if (line.includes(person)) {
        throw new Error(
          `${nameOf(file, person)} is recorded as their own ancestor: ${
            [...line, person].join(", ")
          }.`,
        );
      }
      for (const via of use.filter((l) => l.child === person)) {
        const below = [...line, person];
        // A bad draft shouldn't stop the tree from being built.
        if (allowCycles && below.includes(via.parent)) continue;
        places.push({
          n: n * 2n + (via.role === "mother" ? 1n : 0n),
          person: via.parent,
          via,
          line: below,
        });
      }
    }
    return places;
  };
  const position = ({ n, person, via }: Place) => ({
    number: String(n),
    person,
    name: nameOf(file, person),
    via: via?.claim.name ?? null,
    confidence: via ? confidenceOf(via.claim) ?? null : null,
    approvedBy: via?.claim.status === "signed_off"
      ? via.claim.decision!.from
      : null,
  });
  const inTree = walk(signed, proband, false).map(position);
  const key = (p: { number: string; person: string }) =>
    `${p.number} ${p.person}`;
  const official = new Set(inTree.map(key));

  const cutoff = new Date(Date.parse(at) - recheckDays * MS_PER_DAY)
    .toISOString();
  const everyone = walk(links, proband, true);
  const signedOff = new Set(starts.flatMap((start) => {
    const places = start === proband ? inTree : walk(signed, start, false);
    return places.map((p) => p.person);
  }));
  /** Everyone's nearest place in each tree they are in, in the order of roots. */
  const nearest = new Map<string, Map<string, bigint>>();
  for (const start of starts) {
    const places = start === proband ? everyone : walk(links, start, true);
    for (const { person, n } of places) {
      const theirs = nearest.get(person) ?? new Map<string, bigint>();
      nearest.set(person, theirs);
      const known = theirs.get(start);
      if (known === undefined || n < known) theirs.set(start, n);
    }
  }
  return {
    proband,
    probands: starts,
    positions: inTree,
    drafts: everyone.map((p) => ({
      ...position(p),
      status: p.via?.claim.status ?? "signed_off",
    })).filter((p) => !official.has(key(p))),
    ...reviewLists(file),
    deadEnds: [...nearest].flatMap(([person, theirPlaces]) => {
      // Nobody looks into the living.
      if (isLiving(one(file.people.get(person), "profile"))) return [];
      const known = links.filter((l) => l.child === person).map((l) => l.role);
      const missing = Role.options.filter((role) => !known.includes(role));
      if (missing.length === 0) return [];
      const lastTreeCheck = latestString(
        treeChecks(file, person).map((c) => String(c.at)),
      );
      const treeCheckDue = lastTreeCheck === null || lastTreeCheck < cutoff;
      const theirs = work.filter((w) =>
        w.about.some((p) => root(p) === person)
      );
      const numbers = [...theirPlaces.values()];
      // Someone close to any root is recent, however far off the others are.
      const n = numbers.reduce((a, b) => b < a ? b : a);
      const leaf = {
        person,
        name: nameOf(file, person),
        roots: [...theirPlaces.keys()],
        number: String(numbers[0]),
        signedOff: signedOff.has(person),
        missing,
        ...rankLeaf({
          work: theirs,
          generation: generationOf(n),
          treeCheckDue,
        }),
        questions: theirs.map((w) => w.question),
        investigating: theirs.some((w) => w.investigating),
        lastTreeCheck,
        treeCheckDue,
      };
      return [{
        leaf,
        high: theirs.reduce((sum, w) => sum + w.high, 0),
        n,
      }];
    }).sort((a, b) =>
      Rank.options.indexOf(a.leaf.rank) - Rank.options.indexOf(b.leaf.rank) ||
      b.high - a.high ||
      compareBigInt(a.n, b.n)
    ).map(({ leaf }) => leaf),
    at,
  };
}

/** Looks at public trees, under every ID this person is known by. */
function treeChecks(file: File, person: string) {
  const root = identities(file.claims);
  return [...file.people].filter(([id]) => root(id) === root(person))
    .flatMap(([, data]) => all(data, "treeCheck"));
}

/** Render a Markdown summary page for one person from the loaded family file. */
export function personPage(file: File, person: string): string {
  const root = identities(file.claims);
  const isThem = (id = "") => root(id) === root(person);
  const data = file.people.get(person);
  const profile = one(data, "profile") ?? { name: person };
  const lines = [`# ${profile.name}`, ""];
  if (profile.story) lines.push(String(profile.story), "");
  for (const e of inOrder(eventsOf(profile))) {
    const others = e.participants.map((p) =>
      `${p.person ? nameOf(file, p.person) : p.nameRef}, ${p.role}`
    );
    const detail = [
      e.date?.raw,
      e.place?.raw,
      e.note,
      others.length > 0 && `With ${others.join("; ")}`,
    ].filter(Boolean).join(" · ");
    const from = e.records.length > 0 ? ` (${e.records.join(", ")})` : "";
    lines.push(`- **${titleOf(e)}:** ${detail}${from}`);
  }
  for (const claim of file.claims) {
    const { subject, object, kind } = claim.statement;
    if (!isThem(subject) && !isThem(object)) continue;
    if ((kind === "father" || kind === "mother") && !isThem(subject)) continue;
    const confidence = confidenceOf(claim);
    const statusLabel =
      claim.status === "signed_off" && claim.decision?.from === "panel"
        ? "approved by the judges, not yet by the owner"
        : claim.status.replaceAll("_", " ");
    lines.push(
      "",
      `## ${describe(file, claim.statement)}`,
      "",
      `**${statusLabel}${confidence ? `, ${confidence}` : ""}.** ${
        claim.case?.argument ?? claim.reason
      }`,
      "",
    );
    for (const e of claim.evidence) {
      const citation = one(file.recordData.get(e.record), "citation");
      const title = citation?.url
        ? `[${citation.title}](${citation.url})`
        : citation?.title ?? e.record;
      lines.push(
        `- ${e.effect === "supports" ? "For" : "Against"}: ${title}, ${
          String(citation?.form ?? "not on file").replaceAll("_", " ")
        }. ${e.says}${e.answer ? ` Answer: ${e.answer}` : ""}`,
      );
    }
    for (const { who, ruledOutBy } of claim.case?.rivals ?? []) {
      lines.push(`- Rival: ${who}. ${ruledOutBy || "Still possible."}`);
    }
    for (const d of claim.ruling?.dissent ?? []) {
      lines.push(`- Judge who disagreed: ${d}`);
    }
    for (const u of claim.case?.unread ?? []) {
      lines.push(`- Not read yet: ${u}`);
    }
    if (claim.status !== "signed_off") {
      for (const w of claim.why) lines.push(`- To do: ${w}`);
    }
  }
  const checks = treeChecks(file, person);
  if (checks.length > 0) lines.push("", "## Public trees (clues only)", "");
  for (const c of checks) {
    lines.push(
      `- ${String(c.at).slice(0, 10)}, ${c.site}, ${c.looked}: ${c.result}`,
    );
  }
  return lines.join("\n") + "\n";
}

/** Behavior definition for the computed family tree, app view, dead ends, and person pages. */
export const behavior = {
  type: "@josh/genealogy/tree",
  version: "2026.12.24.7",
  description:
    "The tree, worked out from approved claims, with drafts, the review list and the dead ends of every root.",
  globalArguments: GlobalArgs,
  upgrades: [
    {
      toVersion: "2026.12.24.7",
      description: "Version bump, no globalArguments schema changes",
      upgradeAttributes: keepAttributes,
    },
  ],
  resources: {
    tree: {
      description: "Signed-off positions, drafts, claims to review, dead ends",
      schema: Tree,
      ...KEEP_EVERYTHING,
    },
    view: {
      description: "The same, made small for the family tree app",
      schema: View,
      lifetime: "infinite" as const,
      garbageCollection: 3,
    },
  },
  files: {
    page: {
      description: "Readable page for one person",
      contentType: "text/markdown",
      lifetime: "infinite" as const,
      garbageCollection: 3,
    },
  },
  methods: {
    refresh: {
      kind: "update",
      description: "Rebuild the tree, the review list and a page per person",
      arguments: z.object({}),
      execute: async (
        _args: Record<string, never>,
        context: Context<GlobalArgs>,
      ) => {
        const [file, asked] = await Promise.all([
          loadFile(context),
          context.queryData(
            'modelType == "@josh/genealogy/question" && dataType == "resource"',
          ),
        ]);
        const at = now();
        const byQuestion = Map.groupBy(asked, (d) => d.modelName);
        const work = [...byQuestion].flatMap(([name, records]) => {
          const left = workLeft(name, records, at);
          return left ? [left] : [];
        });
        const tree = buildTree(
          file,
          // Swamp doesn't fill in defaults or refuse a missing proband.
          GlobalArgs.parse(context.globalArgs),
          at,
          work,
        );
        const handles = [
          await context.writeResource("tree", "tree", tree),
          await context.writeResource("view", "view", buildView(file, tree)),
        ];
        for (const person of file.people.keys()) {
          handles.push(
            await context.createFileWriter("page", `page-${person}`)
              .writeText(personPage(file, person)),
          );
        }
        return { dataHandles: handles };
      },
    },
  },
};
