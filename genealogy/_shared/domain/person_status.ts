import { z } from "npm:zod@4";
import type { JsonRecord } from "../runtime.ts";

/** Whether a person is living or deceased. */
export const PersonStatus = z.enum(["living", "deceased"]);
export type PersonStatus = z.infer<typeof PersonStatus>;

/** Read a stored profile's canonical status, or null when missing. */
export function personStatus(
  profile: JsonRecord | null | undefined,
): PersonStatus | null {
  if (!profile) return null;
  const parsed = PersonStatus.safeParse(profile.status);
  return parsed.success ? parsed.data : null;
}

/** True when a profile is explicitly marked living. */
export const isLiving = (profile: JsonRecord | null | undefined): boolean =>
  personStatus(profile) === "living";

/** True when a profile is explicitly marked deceased. */
export const isDeceased = (profile: JsonRecord | null | undefined): boolean =>
  personStatus(profile) === "deceased";
