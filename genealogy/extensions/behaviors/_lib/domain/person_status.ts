import { z } from "npm:zod@4";
import type { JsonRecord } from "../runtime.ts";

/** Whether a person is living or deceased. */
export const PersonStatus = z.enum(["living", "deceased"]);
export type PersonStatus = z.infer<typeof PersonStatus>;

/**
 * Read a stored profile's status, supporting legacy `{ living: boolean }`
 * profiles. Returns null when no profile is on file or a legacy profile had no
 * status flag.
 */
export function personStatus(
  profile: JsonRecord | null | undefined,
): PersonStatus | null {
  if (!profile) return null;
  if (profile.status === "deceased") return "deceased";
  if (profile.status === "living") return "living";
  if (profile.living === true) return "living";
  if (profile.living === false) return "deceased";
  return null;
}

/** True when a profile is explicitly marked living. */
export const isLiving = (profile: JsonRecord | null | undefined): boolean =>
  personStatus(profile) === "living";

/** True when a profile is explicitly marked deceased. */
export const isDeceased = (profile: JsonRecord | null | undefined): boolean =>
  personStatus(profile) === "deceased";
