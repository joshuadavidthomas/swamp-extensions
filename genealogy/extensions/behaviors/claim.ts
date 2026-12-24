import { join } from "jsr:@std/path@1.1.2";
import { z } from "npm:zod@4";
import {
  all,
  type Context,
  KEEP_EVERYTHING,
  now,
  slug,
} from "./_lib/runtime.ts";
import { Case, Evidence, problemsWith, Statement } from "./_lib/claim_rules.ts";
import { describe, identities, loadFile } from "./_lib/file.ts";
import { loadSearches } from "./_lib/history.ts";
import { packet } from "./_lib/packet.ts";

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

const Propose = Proposal.omit({ at: true });
const Cite = Evidence.omit({ at: true });
const MarkReady = Case.omit({ at: true });
const SetAsideArgs = SetAside.omit({ at: true });

export const behavior = {
  type: "@josh/genealogy/claim",
  version: "2026.12.24.2",
  description:
    "One statement, with the evidence for and against it. It counts only once signed off.",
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
      arguments: z.object({}),
      execute: async (_args: Record<string, never>, context: Context) => {
        const name = context.definition.name;
        const [file, questions, searches] = await Promise.all([
          loadFile(context),
          context.queryData(
            `modelType == "@josh/genealogy/question" && dataType == "resource"`,
          ),
          loadSearches(context),
        ]);
        const claim = file.claims.find((c) => c.name === name);
        if (!claim) throw new Error("Propose the claim first.");
        const folder = join(
          Deno.env.get("TMPDIR") ?? "/tmp",
          "genealogy-packets",
          name,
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
        const page = join(folder, "packet.md");
        await Deno.writeTextFile(
          page,
          packet(file, name, { questions, ...searches }, scans),
        );
        return {
          dataHandles: [
            await context.writeResource("packet", "packet", {
              page,
              scans: [...scans.values()].flat(),
              status: claim.status,
              why: claim.why,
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
        const same = (s: Statement) =>
          JSON.stringify(Statement.parse(s)) === JSON.stringify(args.statement);
        if (earlier && !same(earlier.statement as Statement)) {
          throw new Error(
            `${context.definition.name} already says something else. Start a new claim.`,
          );
        }
        const { kind, subject, object } = args.statement;
        if (kind === "is") {
          const file = await loadFile(context);
          if (file.ruledOut.has(`${subject}|${object}`)) {
            const root = identities(file.claims);
            const ruling = file.claims.find((c) =>
              c.status === "signed_off" && c.statement.kind === "is_not" &&
              c.statement.subject === subject &&
              root(c.statement.object!) === root(object!)
            );
            throw new Error(
              `Already ruled out in ${ruling?.name}: ${ruling?.case?.argument}`,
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
        const names = all(await context.readModelData(args.record), "name")
          .map((n) => n.id);
        const missing = args.names.filter((n) => !names.includes(n));
        if (missing.length > 0) {
          throw new Error(`${args.record} has no name ${missing.join(", ")}.`);
        }
        return {
          dataHandles: [
            await context.writeResource(
              "evidence",
              `evidence-${slug(args.record)}`,
              { ...args, at: now() },
            ),
          ],
        };
      },
    },
    mark_ready: {
      kind: "update",
      description:
        "Make the case and put it on the sign-off list. Refused until the evidence passes the rules",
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
