import { type Context, slug, type StoredRecord } from "./runtime.ts";
import { z } from "npm:zod@4";
import { current, type Holds, Job, State } from "./jobs.ts";
import { SITE_PRESETS } from "./site_registry.ts";

/** An attempt to turn a download into a record. */
export const Filing = z.object({
  record: z.string(),
  job: z.string(),
  error: z.string().nullable(),
  tries: z.number().default(1),
  notBefore: z.string().nullable().default(null),
  gaveUp: z.boolean().default(false),
  at: z.string(),
});
export type Filing = z.infer<typeof Filing>;

const loadByType = <G>(context: Context<G>, modelType: string, spec: string) =>
  context.queryData(
    `modelType == "${modelType}" && specName == "${spec}" && dataType == "resource"`,
  );

const load = <G>(context: Context<G>, type: string, spec: string) =>
  loadByType(context, `@josh/genealogy/${type}`, spec);

export const loadJobs = async <G>(context: Context<G>): Promise<Job[]> =>
  (await load(context, "queue", "job")).map((j) => Job.parse(j.attributes));

export async function loadStates<G>(context: Context<G>) {
  const states = (await load(context, "runner", "state"))
    .map((s) => State.parse(s.attributes));
  return new Map(states.map((s) => [s.job, s]));
}

export async function loadFilings<G>(context: Context<G>) {
  const filings = (await load(context, "desk", "filing"))
    .map((f) => Filing.parse(f.attributes));
  return new Map(filings.map((f) => [f.job, f]));
}
/** Downloading the job again gives its filing a fresh start. */
export const currentFiling = (
  filing: Filing | undefined,
  state: State | null,
) => filing && state && filing.at >= state.at ? filing : null;

/**
 * Whether a download is one of the record's scans. A page saved by hand counts
 * when its file is named after the ID, without the site.
 */
export const isFiled = (job: Job, record: StoredRecord[]) => {
  const id = slug(String(job.arguments.id));
  return record.some((d) => {
    const file = String(d.attributes.file);
    return d.specName === "scanInfo" &&
      (file.startsWith(`${job.site}-${id}.`) || file.startsWith(`${id}.`));
  });
};

/**
 * A record is read once, so every page of it has to be there first. A page we
 * have given up on doesn't hold back the rest.
 */
export const allPagesIn = (
  name: string,
  jobs: Job[],
  states: Map<string, State>,
  filings: Map<string, Filing>,
  record: StoredRecord[],
) =>
  jobs.filter((j) => j.fileAs?.record === name).every((j) => {
    const state = current(j, states.get(j.id));
    return isFiled(j, record) || state?.status === "gave_up" ||
      state?.status === "done" &&
        !!currentFiling(filings.get(j.id), state)?.gaveUp;
  });

async function loadSpecUntil<G>(
  context: Context<G>,
  targetType: string,
  site: string,
  spec: "hold" | "rest",
): Promise<Holds> {
  const out: Record<string, string> = {};
  const found: StoredRecord[] = await loadByType(context, targetType, spec);
  for (const { modelName, name, attributes } of found) {
    if (modelName && modelName !== site) continue;
    const what = name.replace(`${spec}-`, "");
    const until = String(attributes.until);
    if (until > (out[what] ?? "")) out[what] = until;
  }
  return out;
}

const targetSiteType = (site: string, modelType?: string) =>
  modelType ??
    SITE_PRESETS[site]?.modelType ??
    `@josh/genealogy/archives/${site}`;

/** Load real site holds separately from merged hold+rest wait windows. */
export async function loadSitePauses<G>(
  context: Context<G>,
  site: string,
  modelType?: string,
): Promise<{ holds: Holds; wait: Holds }> {
  const targetType = targetSiteType(site, modelType);
  const [holds, rests] = await Promise.all([
    loadSpecUntil(context, targetType, site, "hold"),
    loadSpecUntil(context, targetType, site, "rest"),
  ]);
  const wait: Holds = { ...holds };
  for (const [what, until] of Object.entries(rests)) {
    if (until > (wait[what] ?? "")) wait[what] = until;
  }
  return { holds, wait };
}

export async function loadHolds<G>(
  context: Context<G>,
  site: string,
  modelType?: string,
  { includeRest = true }: { includeRest?: boolean } = {},
): Promise<Holds> {
  if (!includeRest) {
    return await loadSpecUntil(
      context,
      targetSiteType(site, modelType),
      site,
      "hold",
    );
  }
  return (await loadSitePauses(context, site, modelType)).wait;
}
