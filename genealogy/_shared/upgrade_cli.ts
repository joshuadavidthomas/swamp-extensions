/**
 * Shows what `bulk upgrade` would make of the dates, places and event types that
 * are saved, and changes nothing. It reads files that Swamp wrote:
 *
 *   swamp data query 'modelType == "@josh/genealogy/person" && specName == "profile"' --json > profiles.json
 *   swamp data query 'modelType == "@josh/genealogy/record" && specName == "citation"' --json > citations.json
 *   deno run --allow-read upgrade_cli.ts profiles.json citations.json
 *
 * It prints counts and the shape of what is left over, never a name.
 */
import { survey } from "./domain/upgrade.ts";
import type { JsonRecord } from "./runtime.ts";

if (import.meta.main) {
  const [profiles, citations] = Deno.args.map((file) =>
    (JSON.parse(Deno.readTextFileSync(file)).results as {
      content: JsonRecord;
    }[]).map((r) => r.content)
  );
  if (!citations) {
    console.error("Give two files: the profiles, then the citations.");
    Deno.exit(1);
  }
  console.log(JSON.stringify(survey(profiles, citations), null, 2));
}
