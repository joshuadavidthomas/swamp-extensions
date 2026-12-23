export type Handle = { name: string };

export type StoredRecord = {
  name: string;
  specName: string;
  modelName: string;
  modelType: string;
  attributes: Record<string, unknown>;
};

export type FileWriter = {
  writeAll: (content: Uint8Array) => Promise<Handle>;
  writeText: (text: string) => Promise<Handle>;
};

/** The parts of swamp's method context these behaviors use. */
export type Context<G = Record<string, never>> = {
  globalArgs: G;
  definition: { name: string };
  signal: AbortSignal;
  repoDir: string;
  /** Path of a file listed in the manifest. */
  extensionFile: (path: string) => string;
  readResource: (name: string) => Promise<Record<string, unknown> | null>;
  writeResource: (
    spec: string,
    name: string,
    data: Record<string, unknown>,
  ) => Promise<Handle>;
  createFileWriter: (
    spec: string,
    name: string,
    overrides?: { contentType?: string },
  ) => FileWriter;
  readModelData: (behavior: string, spec?: string) => Promise<StoredRecord[]>;
  queryData: (predicate: string) => Promise<StoredRecord[]>;
  dataRepository: {
    getContent: (
      type: string,
      behavior: string,
      name: string,
    ) => Promise<Uint8Array<ArrayBuffer> | null>;
  };
  runModel: (call: {
    modelType: string;
    name: string;
    method: string;
    arguments: Record<string, unknown>;
  }) => Promise<
    { ok: true; resources: Handle[] } | {
      ok: false;
      error: { message: string };
    }
  >;
};

/**
 * Family history is never thinned out. Swamp's docs allow "infinite" here, but
 * its validator only takes a count or a duration, so keep a million versions.
 */
export const KEEP_EVERYTHING = {
  lifetime: "infinite" as const,
  garbageCollection: 1_000_000,
};

export const now = () => new Date().toISOString();

/** Resources of one behavior, by the kind of resource they are. */
export const all = (data: StoredRecord[] | undefined, spec: string) =>
  (data ?? []).filter((d) => d.specName === spec).map((d) => d.attributes);
export const one = (data: StoredRecord[] | undefined, spec: string) =>
  all(data, spec)[0] ?? null;

export function slug(text: string): string {
  return text.toLowerCase().normalize("NFKD").replace(/[^a-z0-9]+/g, "-")
    .replace(/^-+|-+$/g, "").slice(0, 80);
}

export async function sha256(bytes: Uint8Array<ArrayBuffer>): Promise<string> {
  const digest = await crypto.subtle.digest("SHA-256", bytes);
  return Array.from(
    new Uint8Array(digest),
    (b) => b.toString(16).padStart(2, "0"),
  ).join("");
}

export async function getJson(
  url: URL,
  signal: AbortSignal,
): Promise<Record<string, unknown>> {
  const response = await fetch(url, {
    signal: AbortSignal.any([signal, AbortSignal.timeout(60_000)]),
    headers: { accept: "application/json" },
  });
  if (response.status === 429) {
    throw new Error(`Too many requests to ${url.host}`);
  }
  if (!response.ok) throw new Error(`${url.host} returned ${response.status}`);
  return await response.json();
}
