import { assertEquals, assertRejects } from "jsr:@std/assert@1.0.15";
import { behavior } from "./bulk.ts";
import type { Context, JsonRecord } from "../../../_shared/runtime.ts";

function mockContext(overrides: Partial<Context> = {}): Context {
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

const step = (type: string, name: string, method: string) => ({
  type,
  name,
  method,
  arguments: {},
});

function setUp() {
  const ran: string[] = [];
  let result: JsonRecord | undefined;
  const context = mockContext({
    runModel: ({ name, method }) => {
      ran.push(`${name} ${method}`);
      return Promise.resolve(
        name === "bad"
          ? { ok: false, error: { message: "no" } }
          : { ok: true, resources: [] },
      );
    },
    writeResource: (_, name, data) => {
      result = data;
      return Promise.resolve({ name });
    },
  });
  const save = (steps: ReturnType<typeof step>[]) =>
    behavior.methods.save.execute({ steps, atOnce: 2 }, context);
  return { ran, save, result: () => result };
}

Deno.test("a bulk save goes on past a failure, but not for the same record", async () => {
  const { ran, save, result } = setUp();
  await save([
    step("record", "bad", "cite"),
    step("record", "bad", "attach"),
    step("record", "good", "cite"),
    step("record", "good", "may_be_about"),
    step("record", "good", "attach"),
  ]);
  assertEquals(ran.toSorted(), [
    "bad cite",
    "good attach",
    "good cite",
    "good may_be_about",
  ]);
  assertEquals(result(), {
    saved: 3,
    failed: [{ name: "bad", error: "cite: no" }],
  });
});

Deno.test("a bulk save can't cite evidence or sign anything off", async () => {
  const { ran, save } = setUp();
  for (
    const s of [
      step("claim", "c", "cite"),
      step("claim", "c", "mark_ready"),
      step("sign-off", "s", "approve"),
      step("record", "r", "read"),
    ]
  ) await assertRejects(() => save([s]));
  assertEquals(ran, []);
});
