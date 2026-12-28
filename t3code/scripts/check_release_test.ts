// SPDX-License-Identifier: MIT
import {
  assert,
  assertEquals,
  assertMatch,
  assertRejects,
  assertStringIncludes,
  assertThrows,
} from "jsr:@std/assert@1.0.14";
import {
  type JsonObject,
  MAX_REPORT_BYTES,
  normalizeSpec,
} from "../../scripts/spec_report.ts";
import {
  T3AuthError,
  T3ToolError,
  T3TransportError,
} from "../extensions/behaviors/_lib/errors.ts";
import { report } from "./check_release.ts";
import { parseHelp, wasLetIn } from "./observe.ts";
import {
  parseSnapshot,
  PARTS,
  readRecord,
  readSnapshot,
  type Snapshot,
  writeRecord,
} from "./snapshot.ts";
import { COMMANDS, ROUTES, RPCS, TOOLS } from "./surface.ts";
import { findRelease, run, taggedCommit, until } from "./throwaway.ts";

const committed = await readSnapshot();

/** Follow a path of keys into a snapshot's JSON. */
function at(snapshot: Snapshot, ...path: string[]): JsonObject {
  return path.reduce<JsonObject>(
    (found, key) => found[key] as JsonObject,
    snapshot,
  );
}
function altered(change: (snapshot: Snapshot) => void): Snapshot {
  const snapshot = structuredClone(committed);
  change(snapshot);
  return snapshot;
}

Deno.test("the committed snapshot is whole and normalized", () => {
  for (const part of ["tools", "api", "events"] as const) {
    assertEquals(normalizeSpec(committed[part]), committed[part]);
  }
  assertEquals(
    Object.keys(committed.commands).sort(),
    COMMANDS.map((command) => `t3 ${command}`).sort(),
  );
  assertEquals(
    Object.keys(committed.api).sort(),
    [
      ...RPCS.map((tag) => `RPC ${tag}`),
      ...ROUTES.map((route) => `HTTP ${route}`),
    ].sort(),
  );
  // Tools that the release does not have are left out; see contract_test.ts.
  const tools = Object.keys(committed.tools)
    .filter((name) => !name.startsWith("("));
  assertEquals(tools.filter((name) => !TOOLS.includes(name)), []);
});

Deno.test("the committed snapshot holds no value from the machine it came from", () => {
  const text = JSON.stringify(committed);
  assertEquals(
    text.match(/\/Users\/|\/home\/|\/private\/|127\.0\.0\.1|Bearer|whsec_/g),
    null,
  );
});

Deno.test("an unchanged release is not drift", () => {
  const newer = { version: "9.9.9", commit: "a".repeat(40) };
  const after = { ...committed, release: newer };
  assertEquals(report(committed, after), null);
});

Deno.test("changes in what the extension uses are drift", () => {
  const after = altered((snapshot) => {
    delete snapshot.tools.t3_thread_search;
    at(snapshot, "tools", "t3_thread_send", "input", "properties").urgent = {
      type: "boolean",
    };
    delete at(snapshot, "commands", "t3 thread start", "flags")["--title"];
    at(snapshot, "api", "RPC device.list")
      .scopes = ["devices:read"];
    const run = at(snapshot, "events", "thread.run_settled", "properties");
    delete run.outcome;
    snapshot.events["thread.archived"] = { type: "object" };
  });
  const body = report(committed, after) ?? "";
  for (
    const line of [
      "- Removed `t3_thread_search`",
      "- Changed `t3_thread_send`",
      '+ input.properties.urgent.type[]: "boolean"',
      '- flags.--title: "string"',
      '+ scopes[]: "devices:read"',
      "- Changed `thread.run_settled`",
      "- Added `thread.archived`",
      "deno task spec:update",
    ]
  ) assertStringIncludes(body, line);
  assertMatch(body, /^T3 Code `\d+\.\d+\.\d+` \(`[0-9a-f]{12}`\) differs/);
});

Deno.test("a change in any field of a result is drift", () => {
  const after = altered((snapshot) => {
    const list = at(
      snapshot,
      "tools",
      "t3_pending_request",
      "recorded",
      "list",
      "properties",
    );
    list.requests = list.requestIds;
    delete list.requestIds;
    at(snapshot, "tools", "t3_thread_list", "output", "properties").mood = {
      type: "string",
    };
  });
  const body = report(committed, after) ?? "";
  for (
    const line of [
      '- recorded.list.properties.requestIds.type[]: "array"',
      '+ recorded.list.properties.requests.type[]: "array"',
      '+ output.properties.mood.type[]: "string"',
    ]
  ) assertStringIncludes(body, line);
});

Deno.test("text from a release cannot mention people or escape its code block", () => {
  const hostile = "\n```\n@octocat <img src=x> [x](http://x)‮";
  const after = altered((snapshot) => {
    at(snapshot, "tools", "t3_thread_send", "input", "properties")[hostile] = {
      type: "string",
      enum: [hostile],
    };
    snapshot.events[hostile] = { type: "object" };
    at(snapshot, "commands", "t3 project add", "results", "added").text =
      hostile;
  });
  const body = report(committed, after) ?? "";
  assert(body.includes("octocat"));
  assertEquals(body.match(/@octocat|‮|^\[x\]|^<img/m), null);
  // Fences only open and close: nothing inside one can end it.
  const fences = body.split("\n").filter((line) => line.includes("```"));
  assertEquals(fences.filter((line) => !/^ *```(sh|diff)?$/.test(line)), []);
});

Deno.test("a release that changed everything still fits in an issue", () => {
  const after = altered((snapshot) => {
    for (const [index, name] of Object.keys(snapshot.tools).entries()) {
      if (name.startsWith("(")) continue;
      for (let field = 0; field < 200; field++) {
        const input = at(snapshot, "tools", name, "input");
        input.properties = {
          ...input.properties as JsonObject,
          [`field_${index}_${field}`]: { type: "string" },
        };
      }
    }
  });
  const body = report(committed, after) ?? "";
  assert(new TextEncoder().encode(body).length <= MAX_REPORT_BYTES);
  assertStringIncludes(body, "- Changed `write_pull_request_guides`");
});

Deno.test("an incomplete record is refused", async (t) => {
  const whole: JsonObject = committed;
  for (const part of PARTS) {
    await t.step(part, () => {
      for (const value of [undefined, {}, []]) {
        assertThrows(
          () => parseSnapshot({ ...whole, [part]: value as never }, "record"),
          Error,
          `record records no ${part}.`,
        );
      }
    });
  }
  for (
    const release of [{ version: "0.1.16-nightly.1", commit: "a".repeat(40) }, {
      version: "0.1.16",
      commit: "main",
    }]
  ) {
    assertThrows(
      () => parseSnapshot({ ...whole, release }, "record"),
      Error,
      "names no T3 Code release",
    );
  }
});

const CHECK = new URL("./check_release.ts", import.meta.url).pathname;

/** Run the check's command line without access to the network or programs. */
async function runCheck(...args: string[]) {
  const { code, stdout, stderr } = await new Deno.Command(Deno.execPath(), {
    args: [
      "run",
      "--no-prompt",
      "--allow-read",
      CHECK,
      ...args,
    ],
    env: { NO_COLOR: "1" },
  }).output();
  const decode = (bytes: Uint8Array) => new TextDecoder().decode(bytes);
  return { code, stdout: decode(stdout), stderr: decode(stderr) };
}

Deno.test("the exit status tells drift from a failed check", async (t) => {
  const folder = await Deno.makeTempDir();
  const file = `${folder}/record.json`;
  try {
    await t.step("no drift", async () => {
      await writeRecord(file, committed);
      assertEquals(await readRecord(file), committed);
      const { code, stdout } = await runCheck("report", file);
      assertEquals(code, 0);
      assertStringIncludes(stdout, "matches the snapshot");
    });
    await t.step("drift", async () => {
      await writeRecord(
        file,
        altered(({ tools }) => delete tools.t3_thread_search),
      );
      const { code, stdout } = await runCheck("report", file);
      assertEquals(code, 10);
      assertStringIncludes(stdout, "- Removed `t3_thread_search`");
    });
    const broken = {
      "a record cut short": '{"release": {',
      "a record without tools": JSON.stringify({ ...committed, tools: {} }),
    };
    for (const [name, text] of Object.entries(broken)) {
      await t.step(name, async () => {
        await Deno.writeTextFile(file, text);
        const { code, stdout, stderr } = await runCheck("report", file);
        assertEquals([code, stdout], [1, ""]);
        assertMatch(stderr, /^Spec check failed: /);
      });
    }
    await t.step("a release that cannot be fetched", async () => {
      const { code, stdout } = await runCheck("report");
      assertEquals([code, stdout], [1, ""]);
    });
    await t.step("unknown arguments", async () => {
      assertEquals((await runCheck("compare")).code, 1);
    });
  } finally {
    await Deno.remove(folder, { recursive: true });
  }
});

Deno.test("only a stable release is checked", async () => {
  const published = (version: string) => () =>
    Promise.resolve(Response.json({ version }));
  for (const version of ["0.2.0-nightly.3", "latest", "--prefix=/"]) {
    await assertRejects(
      () => findRelease(undefined, published(version)),
      Error,
      "is not a stable T3 Code version",
    );
  }
  await assertRejects(() => findRelease("0.1"), Error, "is not a stable");
});

Deno.test("a tag resolves to the commit it marks", () => {
  const tag = "refs/tags/v1.0.0";
  const object = "a".repeat(40);
  const commit = "b".repeat(40);
  assertEquals(taggedCommit(`${commit}\t${tag}\n`, tag), commit);
  assertEquals(
    taggedCommit(`${object}\t${tag}\n${commit}\t${tag}^{}\n`, tag),
    commit,
  );
  assertThrows(() => taggedCommit("", tag), Error, "has no tag v1.0.0");
});

Deno.test("waiting ends with an error when nothing comes", async () => {
  await assertRejects(
    () => until("a reply", () => Promise.resolve(undefined), 1),
    Error,
    "Gave up waiting for a reply.",
  );
});

Deno.test("a program that takes too long ends with all it started", async () => {
  const started = Date.now();
  // The inner sleep holds the output open when only the shell is stopped.
  const args = ["-c", "sleep 20 & echo started; wait"];
  await assertRejects(
    () => run("/bin/sh", { args, timeoutMs: 300 }),
    Error,
    "sh -c took over 300 ms.",
  );
  assert(Date.now() - started < 10_000);
});

Deno.test("only a request that was let in shows that it needs no scope", () => {
  const letIn = [
    new T3ToolError("device.open", "DeviceNotFoundError", "No device d."),
    new T3TransportError("The audio is empty.", 400),
  ];
  const unclear = [
    new T3AuthError("device.open needs a token with devices:read."),
    new T3ToolError("device.open", "defect", "T3 Code hit an internal error."),
    new T3TransportError("T3 Code is unavailable.", 503),
    new T3TransportError("T3 Code closed the connection."),
  ];
  assertEquals(letIn.map(wasLetIn), [true, true]);
  assertEquals(unclear.filter(wasLetIn), []);
});

Deno.test("a command's help lists its arguments and flags", () => {
  const help = `DESCRIPTION
  List runs

USAGE
  t3 workflow list [flags] <run>

ARGUMENTS
  run string    The run

FLAGS
  --json                Print JSON
  --limit, -l integer   How many
  --status choice       Only these (choices: running, done)
  -s, --subject string  About this

GLOBAL FLAGS
  --help, -h            Show help
`;
  assertEquals(parseHelp(help), {
    arguments: ["run string"],
    flags: {
      "--json": "boolean",
      "--limit": "integer",
      "--status": "running, done",
      "--subject": "string",
    },
  });
  assertThrows(() => parseHelp("Unknown command"), Error, "no usage");
});
