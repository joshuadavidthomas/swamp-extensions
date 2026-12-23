import { z } from "npm:zod@4";
import {
  all,
  type Context,
  KEEP_EVERYTHING,
  now,
  one,
} from "./_lib/runtime.ts";
import { Confidence } from "./_lib/claim_rules.ts";
import {
  describe,
  type File,
  identities,
  type JudgedClaim,
  loadFile,
  nameOf,
  Review,
  reviewLists,
} from "./_lib/file.ts";

const GlobalArgs = z.object({
  proband: z.string().describe("Person behavior the tree starts from"),
  recheckDays: z.number().int().positive().default(90).describe(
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
});
const Tree = z.object({
  proband: z.string(),
  positions: z.array(Position).describe("Signed off all the way down"),
  drafts: z.array(Position.extend({ status: z.string() })).describe(
    "Where people would go if every open claim were signed off",
  ),
  ...Review.shape,
  deadEnds: z.array(z.object({
    person: z.string(),
    name: z.string(),
    missing: z.array(Role),
    lastTreeCheck: z.string().nullable(),
    treeCheckDue: z.boolean(),
  })),
  at: z.string(),
});
type Tree = z.infer<typeof Tree>;

type Link = {
  child: string;
  parent: string;
  role: z.infer<typeof Role>;
  claim: JudgedClaim;
};

export function buildTree(
  file: File,
  { proband, recheckDays }: GlobalArgs,
  at: string,
): Tree {
  if (!file.people.has(proband)) {
    throw new Error(`Nobody on file is called ${proband}. Set proband.`);
  }
  const root = identities(file.claims);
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
  const walk = (use: Link[]): Place[] => {
    const places: Place[] = [{ n: 1n, person: root(proband), line: [] }];
    for (const { n, person, line } of places) {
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
        if (use !== signed && below.includes(via.parent)) continue;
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
    confidence: via?.claim.case?.confidence ?? null,
  });
  const inTree = walk(signed).map(position);
  const key = (p: { number: string; person: string }) =>
    `${p.number} ${p.person}`;
  const official = new Set(inTree.map(key));

  const cutoff = new Date(Date.parse(at) - recheckDays * 86_400_000)
    .toISOString();
  return {
    proband,
    positions: inTree,
    drafts: walk(links).map((p) => ({
      ...position(p),
      status: p.via?.claim.status ?? "signed_off",
    })).filter((p) => !official.has(key(p))),
    ...reviewLists(file),
    deadEnds: [...new Set(inTree.map((p) => p.person))].flatMap((person) => {
      const known = signed.filter((l) => l.child === person).map((l) => l.role);
      const missing = Role.options.filter((role) => !known.includes(role));
      if (missing.length === 0) return [];
      const lastTreeCheck = treeChecks(file, person)
        .map((c) => String(c.at)).sort().at(-1) ?? null;
      return [{
        person,
        name: nameOf(file, person),
        missing,
        lastTreeCheck,
        treeCheckDue: lastTreeCheck === null || lastTreeCheck < cutoff,
      }];
    }),
    at,
  };
}

/** Looks at public trees, under every ID this person is known by. */
function treeChecks(file: File, person: string) {
  const root = identities(file.claims);
  return [...file.people].filter(([id]) => root(id) === root(person))
    .flatMap(([, data]) => all(data, "treeCheck"));
}

export function personPage(file: File, person: string): string {
  const root = identities(file.claims);
  const isThem = (id = "") => root(id) === root(person);
  const data = file.people.get(person);
  const profile = one(data, "profile") ?? { name: person };
  const lines = [`# ${profile.name}`, ""];
  if (profile.story) lines.push(String(profile.story), "");
  for (const e of (profile.events ?? []) as Record<string, string>[]) {
    const detail = [e.date, e.place, e.note].filter(Boolean).join(" · ");
    lines.push(`- **${e.type}:** ${detail}${e.record ? ` (${e.record})` : ""}`);
  }
  for (const claim of file.claims) {
    const { subject, object, kind } = claim.statement;
    if (!isThem(subject) && !isThem(object)) continue;
    if ((kind === "father" || kind === "mother") && !isThem(subject)) continue;
    lines.push(
      "",
      `## ${describe(file, claim.statement)}`,
      "",
      `**${claim.status.replace("_", " ")}${
        claim.case ? `, ${claim.case.confidence}` : ""
      }.** ${claim.case?.argument ?? claim.reason}`,
      "",
    );
    for (const e of claim.evidence) {
      const citation = one(file.recordData.get(e.record), "citation");
      const title = citation?.url
        ? `[${citation.title}](${citation.url})`
        : citation?.title ?? e.record;
      lines.push(
        `- ${e.effect === "supports" ? "For" : "Against"}: ${title}, ${
          String(citation?.form ?? "not on file").replace("_", " ")
        }. ${e.says}${e.answer ? ` Answer: ${e.answer}` : ""}`,
      );
    }
    for (const { who, ruledOutBy } of claim.case?.rivals ?? []) {
      lines.push(`- Rival: ${who}. ${ruledOutBy || "Still possible."}`);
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

export const behavior = {
  type: "@josh/genealogy/tree",
  version: "2026.12.23.4",
  description:
    "The tree, worked out from signed-off claims, with drafts and the review list beside it.",
  globalArguments: GlobalArgs,
  resources: {
    tree: {
      description: "Signed-off positions, drafts, claims to review, dead ends",
      schema: Tree,
      ...KEEP_EVERYTHING,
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
        const file = await loadFile(context);
        const tree = buildTree(
          file,
          // Swamp doesn't fill in defaults or refuse a missing proband.
          GlobalArgs.parse(context.globalArgs),
          now(),
        );
        const handles = [await context.writeResource("tree", "tree", tree)];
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
