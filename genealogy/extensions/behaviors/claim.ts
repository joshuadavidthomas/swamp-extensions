// swamp-quality-ignore testing-completeness
import { join } from "jsr:@std/path@1.1.2";
import { z } from "npm:zod@4";
import {
  all,
  type Context,
  KEEP_EVERYTHING,
  now,
  sha256,
  slug,
} from "../../_shared/runtime.ts";
import {
  Case,
  Decision,
  Evidence,
  problemsWith,
  Ruling,
  Statement,
  Verdict,
} from "../../_shared/claim_rules.ts";
import { describe, identities, loadFile } from "../../_shared/file.ts";
import { readDeskSettings } from "../../_shared/desk_settings.ts";
import { loadSearches } from "../../_shared/history.ts";
import {
  neverSearched,
  openOnlineToGet,
  packet,
  questionsAbout,
} from "../../_shared/packet.ts";
import { cannotVote, hear } from "../../_shared/panel.ts";
import { makerOf } from "../../_shared/reader_backends.ts";
import { decodeRecord } from "../../_shared/record_rules.ts";
import { resolveSites, searchableSites } from "../../_shared/site_registry.ts";
import { evidenceNow } from "../../_shared/trial.ts";

const Proposal = z.object({
  statement: Statement,
  by: z.string(),
  reason: z.string().min(1).describe("Where the idea came from"),
  at: z.string(),
});
const SetAside = z.object({
  by: z.string(),
  reason: z.string().min(1),
  at: z.string(),
});

const Packet = z.object({
  page: z.string().describe(
    "Read this. It is on the computer that runs Swamp, and made again each time",
  ),
  scans: z.array(z.string()).describe("Pictures of the cited records"),
  status: z.string(),
  why: z.array(z.string()).describe("What stands in the way"),
  at: z.string(),
});

const Propose = z.object({
  statement: Statement,
  by: z.string(),
  reason: z.string().min(1).describe("Where the idea came from"),
});
const Cite = z.object({
  record: z.string().describe("Name of the record behavior"),
  effect: z.enum(["supports", "contradicts"]),
  direct: z.boolean().describe("The record states this outright"),
  informed: z.boolean().default(false).describe(
    "Made near the event by someone likely to know. Not a guess about later copies or informants",
  ),
  informant: z.string().optional().describe(
    "Who gave the information, and how they knew. Needed with informed",
  ),
  knewThem: z.boolean().optional().describe(
    "Family testimony only: whoever said it knew these people personally. Leave it out for a story passed down",
  ),
  names: z.array(z.string()).default([]).describe(
    "IDs of the names in the record this leans on, like will-1820#m1",
  ),
  says: z.string().min(1).describe("What the record says about this"),
  answer: z.string().optional().describe(
    "For contradicting evidence: why it does not defeat the claim",
  ),
});
const MarkReady = z.object({
  by: z.string(),
  confidence: z.enum(["proven", "probable"]),
  argument: z.string().min(1).describe(
    "Why these records are about these people",
  ),
  searched: z.string().default("").describe("Where we looked, and what for"),
  rivals: z.array(z.object({
    who: z.string(),
    ruledOutBy: z.string().default("").describe("Empty if still possible"),
  })).default([]),
  unread: z.array(z.string()).default([]).describe(
    "Known records that could settle this and have not been read",
  ),
});
const PacketArgs = z.object({
  forJudge: z.boolean().default(false).describe(
    "Leave out what any earlier judge said",
  ),
});
const GiveVerdict = z.object({
  by: z.string(),
  argument: z.string().min(1).describe(
    "Why these records are about these people",
  ),
  searched: z.string().default("").describe("Where we looked, and what for"),
  rivals: z.array(z.object({
    who: z.string(),
    ruledOutBy: z.string().default("").describe("Empty if still possible"),
  })).default([]),
  unread: z.array(z.string()).default([]).describe(
    "Known records that could settle this and have not been read",
  ),
  model: z.string().min(1).describe("The model judging, such as gpt-6.3-astra"),
  vote: z.enum(["proven", "probable", "reject"]),
  weakestPoint: z.string().min(1),
  leads: z.array(z.object({
    what: z.string().min(1).describe(
      "The exact record, and what it would settle",
    ),
    promise: z.enum(["high", "medium", "low"]).default("medium"),
  })).default([]).describe("What to look for if the panel rejects the claim"),
});
const SetAsideArgs = z.object({
  by: z.string(),
  reason: z.string().min(1),
});

function sameStatement(a: Statement, b: Statement): boolean {
  if (a.kind !== b.kind || a.subject !== b.subject) return false;
  if (a.kind === "fact" && b.kind === "fact") return a.fact === b.fact;
  if (a.kind !== "fact" && b.kind !== "fact") return a.object === b.object;
  return false;
}

async function evidenceResourceName(record: string): Promise<string> {
  const base = slug(record);
  if (base === record) return `evidence-${base}`;
  const digest = await sha256(new TextEncoder().encode(record));
  return `evidence--${base.slice(0, 60)}-${digest.slice(0, 12)}`;
}

/** Behavior definition for a genealogical claim, its evidence, trial, and review packet. */
export const behavior = {
  type: "@josh/genealogy/claim",
  version: "2026.12.27.1",
  description:
    "One statement, with the evidence for and against it. It counts once the judges all find it proven, or the owner signs it off.",
  globalArguments: z.object({}),
  resources: {
    proposal: {
      description: "The statement, who suggested it and why",
      schema: Proposal,
      ...KEEP_EVERYTHING,
    },
    evidence: {
      description: "What one record says for or against",
      schema: Evidence,
      ...KEEP_EVERYTHING,
    },
    case: {
      description: "The argument for accepting it",
      schema: Case,
      ...KEEP_EVERYTHING,
    },
    verdict: {
      description: "What one judge decided, and why",
      schema: Verdict,
      ...KEEP_EVERYTHING,
    },
    ruling: {
      description: "What the judges decided between them",
      schema: Ruling,
      ...KEEP_EVERYTHING,
    },
    admission: {
      description: "The judges letting it into the tree",
      schema: Decision,
      ...KEEP_EVERYTHING,
    },
    packet: {
      description: "Where the last review packet was put",
      schema: Packet,
      lifetime: "infinite" as const,
      garbageCollection: 1,
    },
    setAside: {
      description: "Why nobody should work on this",
      schema: SetAside,
      ...KEEP_EVERYTHING,
    },
  },
  methods: {
    packet: {
      kind: "update",
      description:
        "Lay out everything needed to judge or sign off this claim: readings, scans, uncited records that name them, and what was already tried",
      arguments: PacketArgs,
      execute: async (args: z.infer<typeof PacketArgs>, context: Context) => {
        const name = context.definition.name;
        const [file, questions, searches, deskSettings] = await Promise.all([
          loadFile(context),
          context.queryData(
            `modelType == "@josh/genealogy/question" && dataType == "resource"`,
          ),
          loadSearches(context),
          readDeskSettings(context),
        ]);
        const claim = file.claims.find((c) => c.name === name);
        if (!claim) throw new Error("Propose the claim first.");
        const folder = join(
          Deno.env.get("TMPDIR") ?? "/tmp",
          "genealogy-packets",
          args.forJudge ? `${name}--judge` : name,
        );
        await Deno.mkdir(folder, { recursive: true, mode: 0o700 });
        const scans = new Map<string, string[]>();
        for (const { record } of claim.evidence) {
          const data = file.recordData.get(record);
          const files = [
            ...all(data, "scanInfo").map((s) => ["scan", String(s.file)]),
            ...all(data, "workingCopy").map((
              s,
            ) => ["working-scan", String(s.file)]),
          ];
          const paths = [];
          for (const [kind, scan] of files) {
            const bytes = await context.dataRepository.getContent(
              "@josh/genealogy/record",
              record,
              `${kind}-${scan}`,
            );
            if (!bytes) continue;
            const path = join(
              folder,
              `${record}--${kind === "scan" ? "" : "working-copy-"}${scan}`,
            );
            await Deno.writeFile(path, bytes);
            paths.push(path);
          }
          scans.set(record, paths);
        }
        const places = deskSettings
          ? searchableSites(resolveSites(deskSettings.sites))
          : [];
        const page = join(folder, "packet.md");
        await Deno.writeTextFile(
          page,
          packet(
            file,
            name,
            { questions, ...searches },
            scans,
            args.forJudge,
            places,
          ),
        );
        return {
          dataHandles: [
            await context.writeResource("packet", "packet", {
              page,
              scans: [...scans.values()].flat(),
              status: args.forJudge ? "being judged" : claim.status,
              why: args.forJudge ? [] : claim.why,
              at: now(),
            }),
          ],
        };
      },
    },
    propose: {
      kind: "update",
      description: "State the claim. Refused if it has already been ruled out",
      arguments: Propose,
      execute: async (args: z.infer<typeof Propose>, context: Context) => {
        const earlier = await context.readResource("proposal");
        if (
          earlier &&
          !sameStatement(Statement.parse(earlier.statement), args.statement)
        ) {
          throw new Error(
            `${context.definition.name} already says something else. Start a new claim.`,
          );
        }
        if (args.statement.kind === "is") {
          const { subject, object } = args.statement;
          const file = await loadFile(context);
          if (file.ruledOut.has(`${subject}|${object}`)) {
            const root = identities(file.claims);
            const ruling = file.claims.find((c) =>
              c.status === "signed_off" && c.statement.kind === "is_not" &&
              c.statement.subject === subject &&
              root(c.statement.object) === root(object)
            );
            const detail = ruling?.case?.argument ?? ruling?.reason;
            throw new Error(
              `Already ruled out in ${ruling?.name}: ${detail}`,
            );
          }
        }
        return {
          dataHandles: [
            await context.writeResource("proposal", "proposal", {
              ...args,
              at: now(),
            }),
          ],
        };
      },
    },
    cite: {
      kind: "update",
      description: "Add or update what one record says about the claim",
      arguments: Cite,
      execute: async (args: z.infer<typeof Cite>, context: Context) => {
        if (args.informed && !args.informant?.trim()) {
          throw new Error(
            "Say who gave the information and how they knew, as informant. If nobody can tell, it isn't informed.",
          );
        }
        const data = await context.readModelData(args.record);
        const record = decodeRecord(data);
        if (
          args.knewThem &&
          (record.citation?.form !== "family_testimony" ||
            !args.informant?.trim())
        ) {
          throw new Error(
            "knewThem is for family testimony. Say in informant who it was, and how they knew these people.",
          );
        }
        const names = record.names.map((n) => n.id);
        const missing = args.names.filter((n) => !names.includes(n));
        if (missing.length > 0) {
          throw new Error(`${args.record} has no name ${missing.join(", ")}.`);
        }
        return {
          dataHandles: [
            await context.writeResource(
              "evidence",
              await evidenceResourceName(args.record),
              { ...args, at: now() },
            ),
          ],
        };
      },
    },
    mark_ready: {
      kind: "update",
      description:
        "Put it on the owner's list without a panel, when they ask for that. Refused until the evidence passes the rules",
      arguments: MarkReady,
      execute: async (args: z.infer<typeof MarkReady>, context: Context) => {
        const file = await loadFile(context);
        const claim = file.claims.find((c) =>
          c.name === context.definition.name
        );
        if (!claim) throw new Error("Propose the claim first.");
        const stored = { ...args, at: now() };
        const problems = problemsWith(
          { ...claim, case: stored },
          file.records,
          file.ruledOut,
        );
        if (problems.length > 0) {
          throw new Error(
            `Not ready: ${describe(file, claim.statement)}\n${
              problems.map((p) => `- ${p}`).join("\n")
            }`,
          );
        }
        return {
          dataHandles: [await context.writeResource("case", "case", stored)],
        };
      },
    },
    verdict: {
      kind: "update",
      description:
        "Give one judge's verdict. Two judges from different companies decide it, or a third if they differ. All finding it proven lets it into the tree",
      arguments: GiveVerdict,
      execute: async (
        args: z.infer<typeof GiveVerdict>,
        context: Context,
      ) => {
        const { name } = context.definition;
        const file = await loadFile(context);
        const claim = file.claims.find((c) => c.name === name);
        if (!claim) throw new Error("Propose the claim first.");
        const verdict = Verdict.parse({
          ...args,
          basis: evidenceNow(claim, file.records),
          at: now(),
        });
        const asked = verdict.vote === "proven"
          ? questionsAbout(
            claim,
            await context.queryData(
              `modelType == "@josh/genealogy/question" && dataType == "resource"`,
            ),
          )
          : null;
        const unsearched = verdict.vote === "proven" &&
          neverSearched(file, claim, await loadSearches(context));
        const onlineToGet = asked ? openOnlineToGet(asked, verdict.at) : [];
        const refused = cannotVote(
          file,
          claim,
          verdict,
          unsearched,
          onlineToGet,
        );
        if (refused) throw new Error(refused);
        const { ruling, case: agreed, admission, leads } = hear(
          file,
          name,
          verdict,
        );
        const handles = [
          await context.writeResource(
            "verdict",
            `verdict-${slug(makerOf(verdict.model))}`,
            verdict,
          ),
        ];
        if (agreed) {
          handles.push(await context.writeResource("case", "case", agreed));
        }
        if (admission) {
          handles.push(
            await context.writeResource("admission", "admission", admission),
          );
        }
        if (!ruling) return { dataHandles: handles };
        if (leads.length > 0) {
          const targets = asked ?? questionsAbout(
            claim,
            await context.queryData(
              `modelType == "@josh/genealogy/question" && dataType == "resource"`,
            ),
          );
          const failed: string[] = [];
          for (const { question } of targets) {
            for (const [i, lead] of leads.entries()) {
              const result = await context.runModel({
                modelType: "@josh/genealogy/question",
                name: question,
                method: "add_lead",
                arguments: {
                  ...lead,
                  id: `judges-${verdict.at.slice(0, 10)}-${i + 1}-${name}`,
                  from: `the judges of ${name}`,
                },
              });
              if (!result.ok) failed.push(result.error.message);
            }
            ruling.leadsFor.push(question);
          }
          if (targets.length === 0 || failed.length > 0) {
            ruling.note += ` Leads not passed on: ${
              failed.join("; ") || "no question asks about this"
            }.`;
          }
        }
        handles.push(await context.writeResource("ruling", "ruling", ruling));
        return { dataHandles: handles };
      },
    },
    set_aside: {
      kind: "update",
      description:
        "Stop work on it, with the reason. Marking it ready again picks it back up",
      arguments: SetAsideArgs,
      execute: async (
        args: z.infer<typeof SetAsideArgs>,
        context: Context,
      ) => ({
        dataHandles: [
          await context.writeResource("setAside", "set-aside", {
            ...args,
            at: now(),
          }),
        ],
      }),
    },
  },
};
