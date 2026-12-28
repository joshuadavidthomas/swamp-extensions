import { basename } from "jsr:@std/path@1.1.2";
import { z } from "npm:zod@4";
import {
  all,
  type Context,
  type JsonRecord,
  type JsonValue,
  KEEP_EVERYTHING,
  keepAttributes,
  now,
  sha256,
  slug,
} from "../../../_shared/runtime.ts";
import { readDeskSettings } from "../../../_shared/desk_settings.ts";
import { upgradeCitation } from "../../../_shared/domain/upgrade.ts";
import { checkNamed } from "../../../_shared/on_file.ts";
import { isRecording, scanType } from "../../../_shared/scan.ts";
import { resolveSites, SITE_PRESETS } from "../../../_shared/site_registry.ts";
import {
  autoSettlement,
  basisMatches,
  Citation,
  Cite,
  currentReadings,
  MayBeAbout,
  Reading,
  ReadingBasis,
  readingBasisOf,
  Settlement,
} from "../../../_shared/record_rules.ts";

const AUTO_SETTLE = "auto-settle";

const Scan = z.object({
  file: z.string(),
  sha256: z.string(),
  bytes: z.number().int(),
  addedFrom: z.string(),
  read: z.boolean().default(true).describe(
    "False: wait until a claim cites it before reading it",
  ),
  at: z.string(),
});
const Name = z.object({
  id: z.string().describe("Permanent, such as will-1820#m1"),
  name: z.string().describe("As written"),
  role: z.string().describe("head of household, witness, enslaved, heir, ..."),
  details: z.string().default("").describe("Age, place, relationship given"),
  heldBy: z.string().optional().describe(
    "For an enslaved person: who held them, as this record says",
  ),
  living: z.boolean().default(false),
});
const Dispute = z.object({
  by: z.string(),
  reason: z.string().min(1),
  at: z.string(),
});

const Attach = z.object({
  path: z.string().optional().describe("Path to a scan on disk"),
  download: z.object({
    site: z.string().describe("e.g. fold3"),
    id: z.string().describe("The ID it was downloaded with"),
    modelType: z.string().optional().describe(
      "Behavior type that holds the download (defaults to desk site config or @josh/genealogy/archives/<site>)",
    ),
  }).optional().describe("Or a file one of our sites already saved"),
  workingCopy: z.string().optional().describe(
    "For a cropped or sharpened version: how it was made. Never counts as the scan",
  ),
  read: z.boolean().default(true).describe(
    "Have the readers read it now. Give false for a bulk import: then it is read once a claim cites it",
  ),
}).refine(
  (a) => Boolean(a.path) !== Boolean(a.download),
  "Give a path or a download.",
);
const Read = z.object({
  reader: z.string().describe("Who read it: a person, or a model and run"),
  text: z.string().min(1).describe("Word for word, with doubts in [brackets]"),
  blind: z.boolean().default(false).describe(
    "True only when the reader had seen no earlier reading",
  ),
  sealed: z.boolean().optional().describe(
    "True when the reader had no way to look past the scan. False when it was only told not to",
  ),
  unclear: z.array(z.string()).default([]).describe(
    "Doubtful words, and what else they could say",
  ),
  hard: z.boolean().default(false).describe(
    "The reader wants someone else to read it too",
  ),
  basis: ReadingBasis.optional().describe(
    "Evidence revision (scan checksums, scope, dispute timestamp) captured before reading began",
  ),
});
const Settle = z.object({
  by: z.string(),
  differences: z.string().min(1).describe(
    "How the readings differ and why this one, or 'none that matter'",
  ),
  text: z.string().min(1).describe("The reading to use"),
});
const DisputeArgs = z.object({
  by: z.string(),
  reason: z.string().min(1),
});
const MayBeAboutArgs = z.object({
  people: z.array(z.string().regex(/^[a-z0-9][a-z0-9-]*$/)).describe(
    "Person IDs, such as ann-example. Empty when it is about nobody we know of",
  ),
  by: z.string().describe("Who thinks so"),
  evenIfUnknown: z.boolean().default(false).describe(
    "Keep IDs that nobody on file has yet. The desk gives this, so that a wrong one never holds up a download",
  ),
});
const ListNames = z.object({
  names: z.array(Name.omit({ id: true })).min(1),
});

/** Downloads come from Swamp's own copy, so tidying Downloads loses nothing. */
async function load(args: z.infer<typeof Attach>, context: Context) {
  if (args.path) {
    return {
      file: basename(args.path),
      bytes: await Deno.readFile(args.path),
      from: args.path,
    };
  }
  const { site, id, modelType } = args.download!;
  const deskSettings = await readDeskSettings(context);
  const configured = resolveSites(deskSettings?.sites)[site]?.modelType;
  const candidates = [
    ...new Set(
      [
        modelType,
        configured,
        SITE_PRESETS[site]?.modelType,
        `@josh/genealogy/archives/${site}`,
        `@josh/genealogy/${site}`,
      ].filter((candidate): candidate is string => Boolean(candidate)),
    ),
  ];
  let bytes: Uint8Array<ArrayBuffer> | null = null;
  for (const candidate of candidates) {
    bytes = await context.dataRepository.getContent(
      candidate,
      site,
      `scan-${slug(id)}`,
    );
    if (bytes) break;
  }
  if (!bytes) throw new Error(`${site} has no saved file for ${id}.`);
  const extension = scanType(bytes)?.extension ?? "file";
  return {
    file: `${site}-${slug(id)}.${extension}`,
    bytes,
    from: `${site} ${id}`,
  };
}

function refuseToShareTheLiving(
  context: Context,
  visibility: JsonValue | undefined,
  names: JsonRecord[],
) {
  if (visibility === "shareable" && names.some((n) => Boolean(n.living))) {
    throw new Error(
      `${context.definition.name} names a living person, so it stays private.`,
    );
  }
}

function linkTargets(attrs: JsonRecord): string[] {
  const out: string[] = [];
  for (const field of [attrs.copyOf, attrs.partOf]) {
    const parsed = z.string().trim().min(1).safeParse(field);
    if (parsed.success && !out.includes(parsed.data)) out.push(parsed.data);
  }
  return out;
}

async function refuseCyclicLinks(
  context: Context,
  self: string,
  copyOf?: string,
  partOf?: string,
) {
  const targets = linkTargets({ copyOf, partOf });
  if (targets.length === 0) return;
  if (targets.includes(self)) {
    throw new Error(`${self} cannot be a copy or part of itself.`);
  }
  const citations = await context.queryData(
    'modelType == "@josh/genealogy/record" && specName == "citation" && dataType == "resource"',
  );
  const edges = new Map<string, string[]>();
  for (const item of citations) {
    const next = linkTargets(item.attributes);
    if (next.length > 0) edges.set(item.modelName, next);
  }
  edges.set(self, targets);
  const active = new Set<string>();
  const done = new Set<string>();
  const walk = (node: string, trail: string[]) => {
    active.add(node);
    for (const next of edges.get(node) ?? []) {
      if (active.has(next)) {
        throw new Error(
          `Cyclic copyOf/partOf link: ${[...trail, next].join(" -> ")}.`,
        );
      }
      if (!done.has(next)) walk(next, [...trail, next]);
    }
    active.delete(node);
    done.add(node);
  };
  walk(self, [self]);
}

/** Behavior definition for a historical record, its scans, readings, and named people. */
export const behavior = {
  type: "@josh/genealogy/record",
  version: "2026.12.27.3",
  description:
    "One historical document: citation, scans, separate readings and everyone named in it.",
  globalArguments: z.object({}),
  upgrades: [
    {
      toVersion: "2026.12.27.3",
      description:
        "Support @josh/genealogy/archives/* and custom archive modelTypes on attach",
      upgradeAttributes: keepAttributes,
    },
  ],
  resources: {
    citation: {
      description: "What the document is and where it is held",
      schema: Citation,
      ...KEEP_EVERYTHING,
    },
    mayBeAbout: {
      description: "Who it may be about. For finding it, never evidence",
      schema: MayBeAbout,
      ...KEEP_EVERYTHING,
    },
    scanInfo: {
      description: "Checksum and origin of a stored scan",
      schema: Scan,
      ...KEEP_EVERYTHING,
    },
    workingCopy: {
      description: "A cropped or sharpened version, and how it was made",
      schema: Scan.extend({ made: z.string() }),
      ...KEEP_EVERYTHING,
    },
    reading: {
      description: "One reader's transcription",
      schema: Reading,
      ...KEEP_EVERYTHING,
    },
    settlement: {
      description: "The reading to use, after comparing them",
      schema: Settlement,
      ...KEEP_EVERYTHING,
    },
    dispute: {
      description: "Why the readings so far can't be trusted",
      schema: Dispute,
      ...KEEP_EVERYTHING,
    },
    name: {
      description:
        "One person named in the document, whoever they turn out to be",
      schema: Name,
      ...KEEP_EVERYTHING,
    },
  },
  files: {
    scan: {
      description: "Untouched scan, or a working copy",
      contentType: "application/octet-stream",
      ...KEEP_EVERYTHING,
    },
  },
  methods: {
    cite: {
      kind: "update",
      description: "Record what the document is and where it is held",
      arguments: Cite,
      execute: async (args: z.infer<typeof Cite>, context: Context) => {
        const data = await context.readModelData(context.definition.name);
        refuseToShareTheLiving(
          context,
          args.visibility,
          all(data, "name"),
        );
        await refuseCyclicLinks(
          context,
          context.definition.name,
          args.copyOf,
          args.partOf,
        );
        return {
          dataHandles: [
            await context.writeResource("citation", "citation", args),
          ],
        };
      },
    },
    upgrade: {
      kind: "update",
      description:
        "Save an old date and place in today's shape. Changes nothing else, and does nothing the second time",
      arguments: z.object({}),
      execute: async (_args: Record<string, never>, context: Context) => {
        const stored = await context.readResource("citation");
        const better = stored && upgradeCitation(stored);
        return {
          dataHandles: better
            ? [await context.writeResource("citation", "citation", better)]
            : [],
        };
      },
    },
    may_be_about: {
      kind: "update",
      description:
        "Say who the record may be about, so it shows on their page. Never counts as evidence. The new list replaces the last one",
      arguments: MayBeAboutArgs,
      execute: async (
        args: z.infer<typeof MayBeAboutArgs>,
        context: Context,
      ) => {
        if (!await context.readResource("citation")) {
          throw new Error("Cite the record before saying who it may be about.");
        }
        if (!args.evenIfUnknown) {
          await checkNamed(context, { people: args.people });
        }
        return {
          dataHandles: [
            await context.writeResource("mayBeAbout", "may-be-about", {
              people: [...new Set(args.people)],
              by: args.by,
              at: now(),
            }),
          ],
        };
      },
    },
    attach: {
      kind: "update",
      description:
        "Store a scan or an MP3 recording with its checksum. Never changes the original",
      arguments: Attach,
      execute: async (args: z.infer<typeof Attach>, context: Context) => {
        const { file, bytes, from } = await load(args, context);
        const kind = scanType(bytes);
        if (!kind) {
          throw new Error(
            `${file} is not a picture, a PDF or an MP3 recording.`,
          );
        }
        const info = {
          file,
          sha256: await sha256(bytes),
          bytes: bytes.length,
          addedFrom: from,
          read: args.read && !isRecording(kind.contentType),
          at: now(),
        };
        const store = (name: string) =>
          context.createFileWriter("scan", name, {
            contentType: kind.contentType,
          }).writeAll(bytes);
        if (args.workingCopy) {
          return {
            dataHandles: [
              await store(`working-scan-${file}`),
              await context.writeResource("workingCopy", `working-${file}`, {
                ...info,
                made: args.workingCopy,
              }),
            ],
          };
        }
        const stored = await context.readResource(`info-${file}`);
        if (stored && stored.sha256 !== info.sha256) {
          throw new Error(
            `A different scan called ${file} is already stored. Rename this one, or say how it was made if it is a working copy.`,
          );
        }
        return {
          dataHandles: [
            await store(`scan-${file}`),
            // Storing the same page again doesn't make it a new one.
            await context.writeResource("scanInfo", `info-${file}`, {
              ...info,
              at: stored?.at ?? info.at,
            }),
          ],
        };
      },
    },
    read: {
      kind: "update",
      description:
        "Add one reader's transcription. A second reader works separately",
      arguments: Read,
      execute: async (args: z.infer<typeof Read>, context: Context) => {
        if (!await context.readResource("citation")) {
          throw new Error("Cite the record before reading it.");
        }
        if (args.basis) {
          const data = await context.readModelData(context.definition.name);
          const currentBasis = readingBasisOf(data);
          if (!basisMatches(args.basis, currentBasis)) {
            throw new Error(
              "The record changed while it was being read (new page, scope, or dispute). Read it again.",
            );
          }
        }
        return {
          dataHandles: [
            await context.writeResource(
              "reading",
              `reading-${slug(args.reader)}`,
              { ...args, at: now() },
            ),
          ],
        };
      },
    },
    settle: {
      kind: "update",
      description:
        "Compare two or more readings and record which one to use, and why",
      arguments: Settle,
      execute: async (args: z.infer<typeof Settle>, context: Context) => {
        const data = await context.readModelData(context.definition.name);
        // Recheck under the record lock. A page, correction or settlement
        // could have arrived since the desk compared the readings.
        let settlement = args;
        if (args.by === AUTO_SETTLE) {
          const agreed = autoSettlement(data);
          if (!agreed || agreed.text !== args.text) return { dataHandles: [] };
          settlement = agreed;
        }
        const readings = currentReadings(data);
        if (readings.length < 2) {
          throw new Error(`Only ${readings.length} reading to compare.`);
        }
        return {
          dataHandles: [
            await context.writeResource("settlement", "settlement", {
              ...settlement,
              at: now(),
            }),
          ],
        };
      },
    },
    dispute: {
      kind: "update",
      description:
        "Withdraw trust in the readings so far. Two new ones are needed",
      arguments: DisputeArgs,
      execute: async (args: z.infer<typeof DisputeArgs>, context: Context) => ({
        dataHandles: [
          await context.writeResource("dispute", "dispute", {
            ...args,
            at: now(),
          }),
        ],
      }),
    },
    list_names: {
      kind: "update",
      description:
        "Give people named in the document permanent IDs. Include witnesses, neighbors and enslaved people",
      arguments: ListNames,
      execute: async (args: z.infer<typeof ListNames>, context: Context) => {
        const record = context.definition.name;
        const citation = await context.readResource("citation");
        refuseToShareTheLiving(context, citation?.visibility, args.names);
        const known = all(await context.readModelData(record), "name").length;
        return {
          dataHandles: await Promise.all(args.names.map((n, i) => {
            const m = `m${known + i + 1}`;
            return context.writeResource("name", `name-${m}`, {
              ...n,
              id: `${record}#${m}`,
            });
          })),
        };
      },
    },
  },
};
