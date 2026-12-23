import { z } from "npm:zod@4";
import { runCommand } from "./command.ts";
import type { Context } from "./runtime.ts";

/** How an agent is told its results are in. Set on the desk. */
export const NotifierConfig = z.discriminatedUnion("kind", [
  z.object({
    kind: z.literal("t3code"),
    runner: z.string().default("t3-runner").describe(
      "Name of a @josh/t3code/runner. Addresses are T3 Code thread IDs",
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

/** Null when nobody is to be told. */
export function notifierFor(
  config: NotifierConfig,
  context: Pick<Context, "runModel" | "repoDir" | "signal">,
): Notifier | null {
  switch (config.kind) {
    case "none":
      return null;
    case "t3code":
      return {
        send: async ({ to, question, message }) => {
          const result = await context.runModel({
            modelType: "@josh/t3code/runner",
            name: config.runner,
            method: "send",
            arguments: {
              threadId: to,
              name: `wake-${question}`,
              prompt: message,
              wait: false,
            },
          });
          return result.ok ? null : result.error.message;
        },
      };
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
