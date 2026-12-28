import { wire } from "./http.ts";
import type { Context, JsonRecord, StoredRecord } from "./runtime.ts";

export const PDF = "%PDF-1.5 a scan";
export const JPG = "\xff\xd8\xff a picture";
export const bytes = (text: string) =>
  Uint8Array.from(text, (c) => c.charCodeAt(0) & 255);

export type Answer = {
  status?: number;
  type?: string;
  body?: string;
  to?: string;
};

export function mockContext(overrides: Partial<Context> = {}): Context {
  const unused = () => {
    throw new Error("unused in test");
  };
  return {
    globalArgs: {},
    definition: { name: "test" },
    signal: new AbortController().signal,
    repoDir: "",
    extensionFile: unused,
    readResource: () => Promise.resolve(null),
    writeResource: (_spec, name) => Promise.resolve({ name }),
    createFileWriter: unused,
    readModelData: () => Promise.resolve([]),
    queryData: () => Promise.resolve([]),
    dataRepository: { getContent: () => Promise.resolve(null) },
    runModel: () => Promise.resolve({ ok: true, resources: [] }),
    ...overrides,
  };
}

/**
 * Run archive methods against an in-memory store and mocked HTTP transport.
 * Waits are recorded without sleeping.
 */
export async function trying(
  answer: (url: URL, form: URLSearchParams | null) => Answer,
  run: (here: {
    context: Context;
    saved: (spec: string) => JsonRecord[];
    names: (spec: string) => string[];
    files: Map<string, Uint8Array>;
    asked: string[];
    waits: number[];
  }) => Promise<void>,
) {
  const store = new Map<string, StoredRecord>();
  const files = new Map<string, Uint8Array>();
  const asked: string[] = [];
  const waits: number[] = [];
  const stored = (spec: string) =>
    [...store.values()].filter((d) => d.specName === spec);
  const context = mockContext({
    definition: { name: "site" },
    readResource: (name) =>
      Promise.resolve(store.get(name)?.attributes ?? null),
    writeResource: (specName, name, attributes) => {
      store.set(name, {
        name,
        specName,
        modelName: "site",
        modelType: "",
        attributes,
      });
      return Promise.resolve({ name });
    },
    readModelData: (_, spec) =>
      Promise.resolve(spec ? stored(spec) : [...store.values()]),
    createFileWriter: (_, name) => ({
      writeAll: (content) => {
        files.set(name, content);
        return Promise.resolve({ name });
      },
      writeText: () => {
        throw new Error("unused in test");
      },
    }),
  });
  const send = wire.send;
  const timer = globalThis.setTimeout;
  wire.send = ({ url, body }) => {
    asked.push(url.href);
    const { status = 200, type = "text/html", body: said = "", to } = answer(
      url,
      body === undefined ? null : new URLSearchParams(body),
    );
    return Promise.resolve({
      status: to ? 302 : status,
      headers: { "content-type": type, location: to },
      bytes: bytes(said),
    });
  };
  // deno-lint-ignore no-explicit-any
  globalThis.setTimeout = ((done: any, ms = 0) => {
    waits.push(ms);
    return timer(done, 0);
  }) as typeof setTimeout;
  try {
    await run({
      context,
      saved: (spec) => stored(spec).map((d) => d.attributes),
      names: (spec) => stored(spec).map((d) => d.name).sort(),
      files,
      asked,
      waits,
    });
  } finally {
    wire.send = send;
    globalThis.setTimeout = timer;
  }
}
