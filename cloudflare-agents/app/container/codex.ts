// SPDX-License-Identifier: MIT
/** Codex, one `codex exec` for each prompt. @module */
import { writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { codexCli } from "agents/harness/container/runtime";
import {
  type AgentProgram,
  answered,
  count,
  type JsonRecord,
  record,
  sinceLast,
  type TurnUsage,
  unanswered,
} from "./turn.ts";

/** A TOML string. JSON's differ only in what they allow unescaped. */
const toml = (text: string): string =>
  JSON.stringify(text).replaceAll("\x7f", "\\u007F");

/** What the session has used so far, with cached input apart from the rest. */
function totalsOf(usage: JsonRecord): TurnUsage {
  const input = count(usage.input_tokens);
  const cached = count(usage.cached_input_tokens);
  return {
    inputTokens: input && Math.max(0, input - (cached ?? 0)),
    outputTokens: count(usage.output_tokens),
    cacheReadTokens: cached,
    cacheWriteTokens: count(usage.cache_write_input_tokens),
    reasoningOutputTokens: count(usage.reasoning_output_tokens),
  };
}

export const codex: AgentProgram = {
  id: "codex",
  stateDirs: [...codexCli.stateDirs ?? []],
  command(turn, given) {
    const { instructions, internet, effort, outputSchema } = turn;
    const config = [
      ...(instructions ? [`developer_instructions=${toml(instructions)}`] : []),
      ...(internet ? [] : [`web_search="disabled"`]),
      ...(effort ? [`model_reasoning_effort=${toml(effort)}`] : []),
    ];
    const command = codexCli.command({
      ...given,
      settings: { ...given.settings, options: { config } },
    });
    if (!outputSchema) return command;
    const path = `${tmpdir()}/schema-${crypto.randomUUID()}.json`;
    writeFileSync(path, JSON.stringify(outputSchema), { mode: 0o644 });
    // The last argument says that the prompt is on its input.
    const argv = [...command.argv.slice(0, -1), "--output-schema", path, "-"];
    return { ...command, argv };
  },
  parser({ model }, given) {
    const inner = codexCli.parser(given);
    return {
      line(text) {
        const update = inner.line(text);
        if (!update.outcome) return update;
        const { outcome } = update;
        if (outcome.status !== "done") {
          return { ...update, outcome: unanswered(outcome.reason, { model }) };
        }
        const totals = totalsOf(record(record(JSON.parse(text)).usage));
        const { usage, state } = sinceLast(given.state, totals);
        return {
          ...update,
          state: { ...update.state, ...state },
          outcome: answered({ text: outcome.text, model, usage }),
        };
      },
      end(exit) {
        const outcome = inner.end(exit);
        return outcome.status === "done"
          ? answered({ text: outcome.text, model })
          : unanswered(outcome.reason, { model });
      },
    };
  },
};
