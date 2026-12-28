import type { Job } from "./jobs.ts";
import { readingsLeft } from "./record_rules.ts";
import { all, one, type StoredRecord } from "./runtime.ts";

/**
 * Records to look at, most wanted first: ones the queue filed, ones a claim
 * leans on, then ones attached by hand. After those come printed downloads
 * somebody stored for later, for when nothing else is waiting. Handwriting
 * stored for later, and a bulk import, are left until a claim cites them.
 */
export function worthReading(
  jobs: Job[],
  cited: string[],
  records: Map<string, StoredRecord[]>,
): string[] {
  const attached = [...records].filter(([, data]) =>
    all(data, "scanInfo").some((s) => s.read !== false)
  ).map(([name]) => name);
  const filed = jobs.flatMap(({ fileAs }) =>
    fileAs && fileAs.read !== false ? [fileAs.record] : []
  );
  const later = jobs.flatMap(({ fileAs }) =>
    fileAs?.read === false && isPrint(records.get(fileAs.record))
      ? [fileAs.record]
      : []
  );
  return [...new Set([...filed, ...cited, ...attached, ...later])]
    .filter((name) => records.has(name));
}

const isPrint = (data: StoredRecord[] | undefined) =>
  one(data, "citation")?.legibility === "clear_print";

/** Scans that are in and still need somebody to read them. */
export const stillToRead = (
  jobs: Job[],
  cited: string[],
  records: Map<string, StoredRecord[]>,
): string[] =>
  worthReading(jobs, cited, records).filter((name) => {
    const data = records.get(name)!;
    return one(data, "citation")?.form === "image" &&
      all(data, "scanInfo").length > 0 && readingsLeft(data) > 0;
  });
