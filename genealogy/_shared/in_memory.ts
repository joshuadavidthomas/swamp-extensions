/** Swamp's part in a test: it keeps what is saved, and runs behaviors on it. */
import type { z } from "npm:zod@4";
import type { Context, JsonRecord, StoredRecord } from "./runtime.ts";

type Data = JsonRecord;
type Method = {
  arguments: z.ZodType;
  // deno-lint-ignore no-explicit-any
  execute: (args: any, context: any) => Promise<unknown>;
};
/** A behavior, or a site a test stands in for. */
export type Runs = { type: string; methods: Record<string, Method> };
type Call = Parameters<Context["runModel"]>[0];

export function inMemory(behaviors: Runs[]) {
  const saved = new Map<string, StoredRecord>();
  const files = new Map<string, Uint8Array<ArrayBuffer>>();
  const ran: Call[] = [];
  const queries: string[] = [];
  const fullType = (type: string) =>
    type.includes("/") ? type : `@josh/genealogy/${type}`;
  const of = (type: string, name: string) => {
    const modelType = fullType(type);
    return {
      /** Straight in, as something saved long ago. */
      put: (specName: string, item: string, attributes: Data) => {
        saved.set(`${modelType} ${name} ${item}`, {
          name: item,
          specName,
          modelName: name,
          modelType,
          // Swamp stores JSON, so what nobody filled in is gone.
          attributes: JSON.parse(JSON.stringify(attributes)),
        });
      },
      get: (item: string) =>
        saved.get(`${modelType} ${name} ${item}`)?.attributes ?? null,
    };
  };
  /** Only the kinds of question our code asks. One it doesn't know is an error. */
  const matches = (d: StoredRecord, predicate: string) =>
    !predicate || predicate.split(" && ").every((part) => {
      const [key, how, ...rest] = part.split(" ");
      if (key === "dataType") return true;
      const value = d[key as "name" | "modelName" | "modelType" | "specName"];
      const wanted = JSON.parse(rest.join(" "));
      if (value === undefined || !["==", "in"].includes(how)) {
        throw new Error(`This test can't answer ${part}`);
      }
      return how === "in" ? wanted.includes(value) : value === wanted;
    });
  const find = (predicate: string) =>
    [...saved.values()].filter((d) => matches(d, predicate));
  const context = (type: string, name: string): Context => ({
    globalArgs: {},
    definition: { name },
    signal: new AbortController().signal,
    repoDir: "/family",
    extensionFile: (path) => path,
    readResource: (item) => Promise.resolve(of(type, name).get(item)),
    writeResource: (spec, item, data) => {
      of(type, name).put(spec, item, data);
      return Promise.resolve({ name: item });
    },
    createFileWriter: (_, item) => {
      const writeAll = (content: Uint8Array) => {
        files.set(`${fullType(type)} ${name} ${item}`, content.slice());
        return Promise.resolve({ name: item });
      };
      return {
        writeAll,
        writeText: (text) => writeAll(new TextEncoder().encode(text)),
      };
    },
    readModelData: (owner, spec) =>
      Promise.resolve(
        [...saved.values()].filter((d) =>
          d.modelName === owner && (!spec || d.specName === spec)
        ),
      ),
    queryData: (predicate) => {
      queries.push(predicate);
      return Promise.resolve(find(predicate));
    },
    dataRepository: {
      getContent: (owner, name, item) =>
        Promise.resolve(files.get(`${owner} ${name} ${item}`) ?? null),
    },
    runModel: async (call) => {
      ran.push(call);
      try {
        await run(
          call.modelType,
          call.name,
          call.method,
          call.arguments,
        );
        return {
          ok: true,
          resources: find(`modelName == ${JSON.stringify(call.name)}`),
        };
      } catch (error) {
        return {
          ok: false,
          error: {
            message: error instanceof Error ? error.message : String(error),
          },
        };
      }
    },
  });
  /** As a caller does: the arguments are checked first, and arrive as JSON. */
  async function run(type: string, name: string, method: string, args: Data) {
    const modelType = fullType(type);
    const behavior = behaviors.find((b) => b.type === modelType);
    const does = behavior?.methods[method];
    if (!does) throw new Error(`This test has no ${type} ${method}`);
    const parsed = does.arguments.parse(JSON.parse(JSON.stringify(args)));
    await does.execute(parsed, context(modelType, name));
  }
  return { of, run, ran, queries, find, context };
}
