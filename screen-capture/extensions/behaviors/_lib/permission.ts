// SPDX-License-Identifier: MIT
/**
 * The Screen Recording permission, read without asking. `CGPreflightScreenCaptureAccess`
 * reports whether the process that captures already holds the grant and never
 * shows the system prompt; JavaScript-for-Automation binds it for `osascript`.
 * macOS attributes the answer to the program that started the capture, so under
 * `swamp serve` it is serve's grant that is read, which is the one a scheduled
 * capture needs.
 *
 * @module
 */
import { type CommandSettings, runChecked } from "./cli.ts";

/** The script `osascript -l JavaScript` runs. */
export const PREFLIGHT_SCRIPT = [
  'ObjC.import("CoreGraphics");',
  'ObjC.bindFunction("CGPreflightScreenCaptureAccess", ["bool", []]);',
  'function run() { return $.CGPreflightScreenCaptureAccess() ? "granted" : "denied"; }',
].join("\n");

/** Says whether Screen Recording is granted; injectable for tests. */
export type PermissionProbe = () => Promise<boolean>;

/** The check's answer shape, as Swamp reads it. */
export interface CheckOutcome {
  pass: boolean;
  errors?: string[];
}

/** The probe that asks macOS through `osascript`. */
export function osascriptProbe(
  settings: CommandSettings,
  osascript: string,
): PermissionProbe {
  return async () => {
    const result = await runChecked(settings, osascript, [
      "-l",
      "JavaScript",
      "-e",
      PREFLIGHT_SCRIPT,
    ]);
    return result.stdout.trim() === "granted";
  };
}

/** The message that tells Josh what to do. */
export const DENIED_MESSAGE =
  "Screen Recording is not granted to the program that runs this capture, so every frame would be a black rectangle. " +
  "Open System Settings > Privacy & Security > Screen & System Audio Recording, turn on the program that runs swamp " +
  "(the terminal, or the launchd agent's swamp binary for `swamp serve`), and restart that program.";

/** Fail closed: anything but a clear "granted" refuses the capture. */
export async function evaluateScreenRecording(
  probe: PermissionProbe,
): Promise<CheckOutcome> {
  try {
    return (await probe())
      ? { pass: true }
      : { pass: false, errors: [DENIED_MESSAGE] };
  } catch (error) {
    return {
      pass: false,
      errors: [
        `Could not read the Screen Recording permission, so it cannot be shown granted: ${
          error instanceof Error ? error.message : String(error)
        }`,
      ],
    };
  }
}
