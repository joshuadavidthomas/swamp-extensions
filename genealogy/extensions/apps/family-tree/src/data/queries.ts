import type { DataQueryReply, SwampClient } from "@swamp-club/app-sdk";
import type { Stored } from "./stored.ts";

export const TYPE = {
  tree: "@josh/genealogy/tree",
  person: "@josh/genealogy/person",
  claim: "@josh/genealogy/claim",
  record: "@josh/genealogy/record",
  signOff: "@josh/genealogy/sign-off",
  chronicle: "@josh/genealogy/chronicle",
} as const;

/** A string in a CEL predicate. */
const quote = (text: string) => JSON.stringify(text);
const PAGE = 500;

export const viewQuery =
  `modelType == ${quote(TYPE.tree)} && specName == "view"`;
export const ownedBy = (
  type: keyof typeof TYPE,
  names: readonly string[],
) =>
  `modelType == ${quote(TYPE[type])} && dataType == "resource" && modelName in [${
    [...new Set(names)].sort().map(quote).join(", ")
  }]`;
/** Stories that any of these people are in. */
export const storiesOf = (people: readonly string[]) =>
  `modelType == ${
    quote(TYPE.chronicle)
  } && specName == "story" && dataType == "resource" && attributes.people.exists(p, p in [${
    [...new Set(people)].sort().map(quote).join(", ")
  }])`;
export const allProfiles =
  `modelType == ${quote(TYPE.person)} && specName == "profile"`;
export const allCitations =
  `modelType == ${quote(TYPE.record)} && specName == "citation"`;
export const allCorrections =
  `modelType == ${quote(TYPE.person)} && specName == "correction"`;
export const changedSince = (at: string) =>
  `modelType in [${
    [TYPE.person, TYPE.claim, TYPE.record, TYPE.signOff].map(quote).join(", ")
  }] && dataType == "resource" && !(specName in ["packet", "correction", "mayBeAbout"]) && createdAt > ${
    quote(at)
  }`;
export const scanQuery = (record: string, data: string) =>
  `modelType == ${quote(TYPE.record)} && modelName == ${
    quote(record)
  } && name == ${quote(data)}`;

type PageQuery = {
  predicate: string;
  limit: number;
  sort: { field: "createdAt"; direction: "asc" };
  cursor?: string;
};

/** Serve stops at 1,000 matches without saying so in the data, so ask by page. */
export async function queryAll(
  client: SwampClient,
  predicate: string,
): Promise<Stored[]> {
  const found: Stored[] = [];
  let cursor: string | undefined;
  do {
    const query: PageQuery = {
      predicate,
      limit: PAGE,
      sort: { field: "createdAt", direction: "asc" },
    };
    if (cursor) query.cursor = cursor;
    const { data } = await client.request<DataQueryReply>("data.query", query);
    found.push(...data.results);
    cursor = data.nextCursor;
  } while (cursor);
  return found;
}
