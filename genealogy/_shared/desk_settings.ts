import { z } from "npm:zod@4";
import { NotifierConfig } from "./notifier.ts";
import { type Context, one } from "./runtime.ts";
import { SiteConfig } from "./site_registry.ts";

/** The desk's own settings, which questions, queue, runner and search-history follow. */
export const DeskSettings = z.object({
  maxInvestigations: z.number().int().min(1).max(50).default(2).describe(
    "Questions being investigated at once",
  ),
  notifier: NotifierConfig.default({ kind: "none" }).describe(
    "How agents are told their results are in",
  ),
  repository: z.string().optional().describe(
    "Full path of the folder agents should run Swamp in. Needed when `swamp serve` runs from a separate clone, since no other command can run there",
  ),
  sites: z.array(SiteConfig).optional().describe(
    "Active archive sites (shorthand names for @josh/genealogy/archives/* or custom {name, modelType, methods} entries). Omit to enable only web-archive",
  ),
});
export type DeskSettings = z.infer<typeof DeskSettings>;

const saved = async <G>(context: Context<G>) =>
  one(await context.readModelData("desk"), "settings");

/** Read saved desk settings if a desk exists; returns null in core-only repositories. */
export async function readDeskSettings<G>(
  context: Context<G>,
): Promise<DeskSettings | null> {
  const settings = await saved(context);
  return settings ? DeskSettings.parse(settings) : null;
}

/** A behavior can't see another's settings, so the desk saves them as data. */
export async function askDesk<G>(context: Context<G>): Promise<DeskSettings> {
  const result = await context.runModel({
    modelType: "@josh/genealogy/desk",
    name: "desk",
    method: "save_settings",
    arguments: {},
  });
  if (!result.ok) throw new Error(result.error.message);
  return DeskSettings.parse(await saved(context));
}

/**
 * As the desk last saved them. It does so just before it wakes anyone, and it
 * can't be asked while it is waiting for us.
 */
export async function savedSettings<G>(
  context: Context<G>,
): Promise<DeskSettings> {
  const settings = await saved(context);
  return settings ? DeskSettings.parse(settings) : await askDesk(context);
}
