// SPDX-License-Identifier: MIT
/** Claude Code, one `claude -p` for each prompt. @module */
import { claudeCodeCli } from "agents/harness/container/runtime";
import {
  type AgentProgram,
  type Answer,
  answered,
  count,
  record,
  sinceLast,
  type TurnUsage,
  unanswered,
} from "./turn.ts";

const WRITES = ["Edit", "MultiEdit", "Write", "NotebookEdit"];
const BROWSES = ["WebFetch", "WebSearch"];

/** What the session has used so far, with its subagents. */
function totalsOf(result: Record<string, unknown>): TurnUsage {
  const models = Object.values(record(result.modelUsage)).map(record);
  const total = (name: string) =>
    models.reduce((sum, each) => sum + (count(each[name]) ?? 0), 0);
  return {
    inputTokens: total("inputTokens"),
    outputTokens: total("outputTokens"),
    cacheReadTokens: total("cacheReadInputTokens"),
    cacheWriteTokens: total("cacheCreationInputTokens"),
    reasoningOutputTokens: total("thinkingTokens"),
    costUsd: count(result.total_cost_usd),
  };
}

/** The model that wrote the most, which is the one that was asked for. */
function modelOf(result: Record<string, unknown>): string | undefined {
  const written = Object.entries(record(result.modelUsage)).map((
    [model, usage],
  ): [string, number] => [model, count(record(usage).outputTokens) ?? 0]);
  return written.sort(([, a], [, b]) => b - a)[0]?.[0];
}

export const claude: AgentProgram = {
  id: "claude",
  stateDirs: [...claudeCodeCli.stateDirs ?? []],
  command(turn, given) {
    const { instructions, readOnly, internet, effort, outputSchema } = turn;
    const disallowedTools = [
      ...(readOnly ? WRITES : []),
      ...(internet ? [] : BROWSES),
    ];
    const options = {
      disallowedTools,
      ...(instructions && { appendSystemPrompt: instructions }),
    };
    const command = claudeCodeCli.command({
      ...given,
      settings: { ...given.settings, options },
    });
    return {
      ...command,
      argv: [
        ...command.argv,
        ...(effort ? ["--effort", effort] : []),
        ...(outputSchema
          ? ["--json-schema", JSON.stringify(outputSchema)]
          : []),
      ],
    };
  },
  parser({ model }, given) {
    const inner = claudeCodeCli.parser(given);
    let truncated: boolean | undefined;
    return {
      line(text) {
        const update = inner.line(text);
        const line = record(JSON.parse(text));
        if (line.type === "assistant") {
          truncated = record(line.message).stop_reason === "max_tokens" ||
            undefined;
        }
        if (!update.outcome) return update;
        const { status } = update.outcome;
        const { usage, state } = sinceLast(given.state, totalsOf(line));
        const details: Answer = {
          model: modelOf(line) ?? model,
          usage: { ...usage, numTurns: count(line.num_turns) },
          truncated,
        };
        const kept = { ...update, state: { ...update.state, ...state } };
        if (status !== "done") {
          const limited = [429, 529].includes(Number(line.api_error_status));
          const { reason } = update.outcome;
          return {
            ...kept,
            outcome: unanswered(reason, {
              ...details,
              capacityStop: limited || undefined,
            }),
          };
        }
        // With a schema, `result` is only what Claude says about its answer.
        const structured = line.structured_output;
        return {
          ...kept,
          outcome: answered({
            ...details,
            text: structured === undefined || structured === null
              ? update.outcome.text
              : JSON.stringify(structured),
          }),
        };
      },
      end(exit) {
        const outcome = inner.end(exit);
        return outcome.status === "done"
          ? answered({ text: outcome.text })
          : unanswered(outcome.reason, { model });
      },
    };
  },
};
