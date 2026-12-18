// SPDX-License-Identifier: MIT
/**
 * What the two agents' programs share, and the two texts that go between them
 * and the Durable Object. The SDK carries a prompt and an answer as text only,
 * so both are JSON: a prompt with its options, and an answer with its usage.
 *
 * @module
 */
import type {
  CliAdapterOptions,
  CliParser,
  CliTurn,
} from "agents/harness/container/runtime";
import { z } from "zod";

/**
 * Start of the id of an operation that only starts the container. No caller's
 * id can have a colon.
 */
export const START_PREFIX = "start:";

/** A prompt, as its operation carries it. */
export interface Prompt {
  prompt: string;
  effort?: string;
  /** JSON Schema of the final answer. */
  outputSchema?: object;
}

/** Tokens and cost, as the agent's program counts them. */
export interface TurnUsage {
  inputTokens?: number;
  outputTokens?: number;
  cacheReadTokens?: number;
  cacheWriteTokens?: number;
  reasoningOutputTokens?: number;
  costUsd?: number;
  numTurns?: number;
}

/** How a prompt ended, as the text or the reason of its operation. */
export interface Answer {
  text?: string;
  /** Why there is no answer, in the program's words. */
  error?: string;
  model?: string;
  usage?: TurnUsage;
  truncated?: boolean;
  /** It ended on a rate limit or an overloaded provider. */
  capacityStop?: boolean;
}

/** What the Durable Object sets for a whole session. */
export interface SessionOptions {
  instructions?: string;
  /** The checkout cannot be changed, so do not offer tools that would. */
  readOnly?: boolean;
  /** The container has the Internet. */
  internet?: boolean;
}

/** What a program is started with and how its output is read. */
export interface Turn extends Prompt, SessionOptions {
  operationId: string;
  model?: string;
  state: CliTurn["state"];
}

/** A program that runs one prompt at a time. */
export interface AgentProgram {
  id: string;
  stateDirs: string[];
  command(turn: Turn, given: CliTurn): ReturnType<CliAdapterOptions["command"]>;
  parser(turn: Turn, given: CliTurn): CliParser;
}

/** A value from JSON. */
export type JsonValue =
  | string
  | number
  | boolean
  | null
  | readonly JsonValue[]
  | { readonly [key: string]: JsonValue };

/** One JSON object, by key. */
export type JsonRecord = { readonly [key: string]: JsonValue };

const JsonValueSchema = z.json();
const JsonRecordSchema = z.record(z.string(), JsonValueSchema);
const CountSchema = z.number().finite().nonnegative();

/** An object from JSON, or an empty one. */
export const record = (value: JsonValue | undefined): JsonRecord => {
  const parsed = JsonRecordSchema.safeParse(value);
  return parsed.success ? parsed.data : {};
};

/** Where a session keeps what it had used before this prompt. */
const TOTALS = "usage";

/** One prompt's share of the session's usage. */
export interface UsageDelta {
  usage: TurnUsage;
  state: Record<string, string>;
}

/** The outcome of a prompt without an answer. */
export interface Unanswered {
  status: "unanswered";
  reason: string;
}

/** The outcome of a prompt with an answer. */
export interface Answered {
  status: "done";
  text: string;
}

/**
 * The usage of one prompt. Both programs count for the whole session, so this
 * takes off what there was before, and keeps the new totals for the next one.
 */
export function sinceLast(
  state: CliTurn["state"],
  totals: TurnUsage,
): UsageDelta {
  const before = record(JSON.parse(state[TOTALS] ?? "{}")) as TurnUsage;
  const usage = Object.fromEntries(
    Object.entries(totals).map(([name, total]) => [
      name,
      total === undefined
        ? undefined
        // Costs are fractions, so take off what adding them up put on.
        : Number(
          Math.max(0, total - (before[name as keyof TurnUsage] ?? 0))
            .toFixed(9),
        ),
    ]),
  );
  return { usage, state: { [TOTALS]: JSON.stringify(totals) } };
}

/** A count from JSON, or nothing. */
export const count = (value: JsonValue | undefined): number | undefined =>
  CountSchema.safeParse(value).data;

/** Wording that the programs use for a limit that passes by itself. */
const CAPACITY =
  /(usage|rate|weekly|session|5-hour)[ _-]?limit|too many requests|overloaded|(api error|status):?\s*(429|529)\b/i;

/** The outcome of a prompt without an answer. */
export function unanswered(
  error: string,
  details: Answer = {},
): Unanswered {
  const capacityStop = details.capacityStop || CAPACITY.test(error) ||
    undefined;
  const answer: Answer = { ...details, error, capacityStop };
  return { status: "unanswered", reason: JSON.stringify(answer) };
}

/** The outcome of a prompt with an answer. */
export const answered = (answer: Answer): Answered => ({
  status: "done",
  text: JSON.stringify(answer),
});

/** Make a program usable for the SDK's CLI adapter. */
export function adapt(program: AgentProgram): CliAdapterOptions {
  const isStart = ({ operationId }: CliTurn) =>
    operationId.startsWith(START_PREFIX);
  const started: CliParser = {
    line: () => ({}),
    end: ({ code, stderr }) =>
      code === 0 ? answered({}) : unanswered(`It cannot run: ${stderr}`),
  };
  const open = (given: CliTurn): [Turn, CliTurn] => {
    const { operationId, state, settings } = given;
    const prompt = JSON.parse(given.prompt) as Prompt;
    const options = record(settings.options) as SessionOptions;
    const turn = { ...options, ...prompt, operationId, state };
    return [{ ...turn, model: settings.model }, {
      ...given,
      prompt: prompt.prompt,
      settings: { model: settings.model },
    }];
  };
  return {
    id: program.id,
    stateDirs: program.stateDirs,
    // A prompt is answered by a program of its own, so `true` is enough here.
    command: (given) =>
      isStart(given) ? { argv: ["true"] } : program.command(...open(given)),
    parser: (given) =>
      isStart(given) ? started : program.parser(...open(given)),
  };
}
