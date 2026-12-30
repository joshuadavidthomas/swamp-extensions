import { z } from "npm:zod@4";
import { laneOf } from "./http.ts";
import type { JsonRecord } from "./runtime.ts";

/** Declarative descriptor for a site behavior that can be queued and tracked. */
export const SiteEntry = z.object({
  name: z.string().regex(/^[a-z0-9][a-z0-9-]*$/).describe(
    "Site behavior name, e.g. familysearch or irish-genealogy",
  ),
  modelType: z.string().min(1).describe(
    "Swamp behavior type, e.g. @josh/genealogy/archives/familysearch",
  ),
  methods: z.array(z.string().min(1)).min(1).default(["search", "download"])
    .describe("Methods the queue may run for this site"),
  searchable: z.boolean().default(true).describe(
    "Include in search-history / go_cold checklists (false for catch-all web-archive)",
  ),
  laneBy: z.enum(["none", "url", "method", "id_prefix"]).default("none")
    .describe("How per-host or per-collection holds are partitioned"),
  methodLanes: z.record(z.string(), z.string()).default({}).describe(
    "Map of method name to lane name when laneBy is 'method'",
  ),
  idPrefixLanes: z.record(z.string(), z.string()).default({}).describe(
    "Map of arguments.id prefix to lane name when laneBy is 'id_prefix'",
  ),
  defaultLane: z.string().optional().describe(
    "Fallback lane name when laneBy is 'method' or 'id_prefix'",
  ),
});
export type SiteEntry = z.infer<typeof SiteEntry>;

/** Either a known site shorthand name or a full custom site descriptor. */
export const SiteConfig = z.union([z.string().min(1), SiteEntry]);
export type SiteConfig = z.infer<typeof SiteConfig>;

export type SiteMap = Record<string, SiteEntry>;

function archivePreset(
  name: string,
  methods: string[],
  extra: Partial<Omit<SiteEntry, "name" | "modelType" | "methods">> = {},
): SiteEntry {
  return SiteEntry.parse({
    name,
    modelType: `@josh/genealogy/archives/${name}`,
    methods,
    ...extra,
  });
}

/**
 * Known presets for `@josh/genealogy/archives/*` sub-extensions and the
 * built-in `@josh/genealogy/web-archive` (data only, zero behavior imports).
 */
export const SITE_PRESETS: SiteMap = {
  "familysearch": archivePreset("familysearch", [
    "search_records",
    "search_text",
    "open_record",
    "open_page",
    "open_image",
    "download",
  ]),
  "newspapers-com": archivePreset("newspapers-com", ["search", "download"]),
  "fold3": archivePreset("fold3", ["search", "open_file", "download"]),
  "findagrave": archivePreset("findagrave", [
    "search",
    "open_memorial",
    "download",
  ]),
  "census-1950": archivePreset("census-1950", ["search", "download"]),
  "archive-org": archivePreset("archive-org", ["search", "search_inside"]),
  "loc-newspapers": archivePreset("loc-newspapers", ["search"]),
  "national-archives": archivePreset("national-archives", [
    "search",
    "open_record",
    "search_people",
    "search_numident",
    "open_person",
    "download",
  ], {
    laneBy: "method",
    methodLanes: {
      search: "catalog",
      open_record: "catalog",
      download: "catalog",
    },
    defaultLane: "aad",
  }),
  "blm-land": archivePreset("blm-land", ["search", "download"]),
  "missouri-heritage": archivePreset("missouri-heritage", [
    "search",
    "open_record",
    "download",
  ]),
  "library-of-virginia": archivePreset("library-of-virginia", [
    "search_chancery",
    "open_case",
    "search_land",
    "download",
  ], {
    laneBy: "id_prefix",
    methodLanes: { search_land: "land" },
    idPrefixLanes: { "land/": "land" },
    defaultLane: "chancery",
  }),
  "web-archive": SiteEntry.parse({
    name: "web-archive",
    modelType: "@josh/genealogy/web-archive",
    methods: ["open_page", "download"],
    searchable: false,
    laneBy: "url",
  }),
};

/** Alias of SITE_PRESETS for callers inspecting all known first-party sites. */
export const BUILTIN_SITES: SiteMap = SITE_PRESETS;

/** All searchable first-party archive site names (excludes catch-all web-archive). */
export const BUILTIN_PLACES = Object.values(SITE_PRESETS)
  .filter((s) => s.searchable)
  .map((s) => s.name);

/**
 * Resolve configured sites from desk settings.
 * When `sites` is omitted, only `web-archive` is enabled by default so repos
 * are never nagged about regional archives they have not pulled.
 */
export function resolveSites(configured?: SiteConfig[]): SiteMap {
  if (!configured) {
    return { "web-archive": SITE_PRESETS["web-archive"] };
  }
  const map: SiteMap = {};
  for (const item of configured) {
    const parsedName = z.string().safeParse(item);
    if (parsedName.success) {
      const name = parsedName.data;
      map[name] = SITE_PRESETS[name] ??
        archivePreset(name, ["search", "download"]);
      continue;
    }
    const parsedEntry = SiteEntry.safeParse(item);
    if (parsedEntry.success) {
      map[parsedEntry.data.name] = parsedEntry.data;
    }
  }
  return map;
}

/** Searchable site names for checklists (`go_cold`, `search-history`, `packet`). */
export function searchableSites(sites: SiteMap): string[] {
  return Object.values(sites)
    .filter((s) => s.searchable)
    .map((s) => s.name);
}

/** Resolve the hold/rest lane for a job on a site, if the site partitions holds. */
export function laneForJob(
  entry: SiteEntry | undefined,
  job: { method: string; arguments: JsonRecord },
): string | undefined {
  if (!entry || entry.laneBy === "none") return undefined;
  switch (entry.laneBy) {
    case "url": {
      const url = z.string().safeParse(job.arguments.url);
      return url.success ? laneOf(url.data) : undefined;
    }
    case "method":
      return entry.methodLanes[job.method] ?? entry.defaultLane;
    case "id_prefix": {
      const fromMethod = entry.methodLanes[job.method];
      if (fromMethod) return fromMethod;
      const id = z.string().safeParse(job.arguments.id);
      if (id.success) {
        for (const [prefix, lane] of Object.entries(entry.idPrefixLanes)) {
          if (id.data.startsWith(prefix)) return lane;
        }
      }
      return entry.defaultLane;
    }
  }
}
