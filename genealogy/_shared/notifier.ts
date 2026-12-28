import { z } from "npm:zod@4";
import { runCommand } from "./command.ts";
import {
  type Context,
  JsonObject,
  type JsonRecord,
  type JsonValue,
} from "./runtime.ts";

/** How an agent is told its results are in. Set on the desk. */
export const NotifierConfig = z.discriminatedUnion("kind", [
  z.object({
    kind: z.literal("behavior"),
    modelType: z.string().min(1).describe(
      "Swamp behavior type to invoke, e.g. @josh/t3code/runner or a webhook/Slack notifier",
    ),
    name: z.string().min(1).describe("Name of the behavior instance to call"),
    method: z.string().min(1).describe("Method name to invoke"),
    arguments: JsonObject.default({}).describe(
      "Arguments template. String values expand {to}, {role}, {question}, {message}, and {repository}",
    ),
  }),
  z.object({
    kind: z.literal("t3code"),
    runner: z.string().default("t3-runner").describe(
      "Shorthand for kind: behavior targeting @josh/t3code/runner send",
    ),
  }),
  z.object({
    kind: z.literal("command"),
    command: z.array(z.string()).min(1).describe(
      "Program and arguments. It gets the message as JSON on stdin, and fails by exiting with anything but 0",
    ),
  }),
  z.object({ kind: z.literal("none") }).describe(
    "Tell nobody. The desk's summary lists questions whose results are in",
  ),
]);
export type NotifierConfig = z.infer<typeof NotifierConfig>;

export type Message = {
  /** Whatever the notifier needs to reach them: a thread, a session, a pane. */
  to: string;
  role: "investigator" | "main";
  /** The question or the reader it is about. */
  question: string;
  message: string;
};
export type Notifier = {
  /** Returns what went wrong, or null. */
  send: (message: Message) => Promise<string | null>;
};

function expandValue(
  value: JsonValue | undefined,
  values: Map<string, string>,
): JsonValue | undefined {
  const text = z.string().safeParse(value);
  if (text.success) {
    return text.data.replace(
      /\{(to|role|question|message|repository)\}/g,
      (token) => values.get(token) ?? token,
    );
  }
  if (Array.isArray(value)) {
    return value.map((item) => expandValue(item, values));
  }
  const obj = JsonObject.safeParse(value);
  if (obj.success) {
    const out: JsonRecord = {};
    for (const [k, v] of Object.entries(obj.data)) {
      out[k] = expandValue(v, values);
    }
    return out;
  }
  return value;
}

function behaviorNotifier(
  config: {
    modelType: string;
    name: string;
    method: string;
    arguments: JsonRecord;
  },
  context: Pick<Context, "runModel" | "repoDir">,
): Notifier {
  return {
    send: async ({ to, role, question, message }) => {
      const values = new Map([
        ["{to}", to],
        ["{role}", role],
        ["{question}", question],
        ["{message}", message],
        ["{repository}", context.repoDir],
      ]);
      const args: JsonRecord = {};
      for (const [k, v] of Object.entries(config.arguments)) {
        args[k] = expandValue(v, values);
      }
      const result = await context.runModel({
        modelType: config.modelType,
        name: config.name,
        method: config.method,
        arguments: args,
      });
      return result.ok ? null : result.error.message;
    },
  };
}

/** Null when nobody is to be told. */
export function notifierFor(
  config: NotifierConfig,
  context: Pick<Context, "runModel" | "repoDir" | "signal">,
): Notifier | null {
  switch (config.kind) {
    case "none":
      return null;
    case "behavior":
      return behaviorNotifier(config, context);
    case "t3code":
      return behaviorNotifier({
        modelType: "@josh/t3code/runner",
        name: config.runner,
        method: "send",
        arguments: {
          threadId: "{to}",
          name: "wake-{question}",
          prompt: "{message}",
          wait: false,
        },
      }, context);
    case "command":
      return {
        send: async (message) => {
          try {
            const { code, err, out } = await runCommand(config.command, {
              input: JSON.stringify({
                ...message,
                repository: context.repoDir,
              }),
              signal: context.signal,
              minutes: 1,
            });
            return code === 0
              ? null
              : `${config.command[0]} exited with ${code}: ${err || out}`;
          } catch (error) {
            return `${config.command[0]} couldn't run: ${error}`;
          }
        },
      };
  }
}
