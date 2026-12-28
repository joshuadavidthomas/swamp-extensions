import { isDeceased } from "./domain/person_status.ts";
import type { Context, StoredRecord } from "./runtime.ts";

/** People, records and names in records that something points to. */
export type Named = {
  people?: string[];
  records?: string[];
  /** Such as will-1820#m1. */
  nameRefs?: string[];
};

const list = (names: Iterable<string>) => [...names].join(", ");

/**
 * Refuses to save a link to something that isn't on file. One question for each
 * kind, however many are named. `own` is whoever is being saved now.
 */
export async function checkNamed<G>(
  context: Context<G>,
  { people = [], records = [], nameRefs = [] }: Named,
  own?: string,
): Promise<void> {
  const wantedPeople = new Set(people.filter((p) => p !== own));
  const wantedRecords = new Set([
    ...records,
    ...nameRefs.map((n) => n.split("#")[0]),
  ]);
  const saved = async (type: string, names: Set<string>, specs: string[]) =>
    names.size === 0 ? [] : await context.queryData(
      `modelType == "@josh/genealogy/${type}" && dataType == "resource" && specName in ${
        JSON.stringify(specs)
      } && modelName in ${JSON.stringify([...names])}`,
    );
  const [profiles, found] = await Promise.all([
    saved("person", wantedPeople, ["profile"]),
    saved("record", wantedRecords, ["citation", "scanInfo", "name"]),
  ]);
  const without = (wanted: Set<string>, data: StoredRecord[]) =>
    wanted.difference(new Set(data.map((d) => d.modelName)));
  const nobody = without(wantedPeople, profiles);
  const nothing = without(wantedRecords, found);
  const names = new Set(
    found.filter((d) => d.specName === "name").map((d) => d.attributes.id),
  );
  const unnamed = new Set(
    nameRefs.filter((n) => !names.has(n) && !nothing.has(n.split("#")[0])),
  );
  const problems: string[] = [];
  if (nobody.size > 0) {
    problems.push(
      `Nobody on file is called ${
        list(nobody)
      }. Draft them first, or correct the ID.`,
    );
  }
  if (nothing.size > 0) {
    problems.push(
      `No record on file is called ${
        list(nothing)
      }. Cite it first, or correct the name.`,
    );
  }
  if (unnamed.size > 0) {
    problems.push(
      `No record lists the name ${
        list(unnamed)
      }. List it first with list_names.`,
    );
  }
  if (problems.length > 0) {
    throw new Error(`Nothing was saved. ${problems.join(" ")}`);
  }
}

/** The living among them, and anyone nobody has said is dead. */
export async function livingAmong<G>(
  context: Context<G>,
  { people = [], nameRefs = [] }: Named,
): Promise<string[]> {
  const ask = async (type: string, specName: string, names: string[]) =>
    names.length === 0 ? [] : await context.queryData(
      `modelType == "@josh/genealogy/${type}" && dataType == "resource" && specName == "${specName}" && modelName in ${
        JSON.stringify([...new Set(names)])
      }`,
    );
  const [profiles, names] = await Promise.all([
    ask("person", "profile", people),
    ask("record", "name", nameRefs.map((n) => n.split("#")[0])),
  ]);
  return [
    ...profiles.filter((d) =>
      people.includes(d.modelName) && !isDeceased(d.attributes)
    ).map((d) => d.modelName),
    ...names.map((d) => d.attributes).filter((n) =>
      nameRefs.includes(String(n.id)) && n.living === true
    ).map((n) => String(n.id)),
  ];
}
