# Handout scan readers (`provider: "handout"`)

Use this workflow only for a scan reader whose `provider` is `handout`. Swamp
notifies you when scans are ready and lists pending task files under `toHandOut`
in `desk where_are_we`.

For each task file:

1. Start one isolated child agent on the `model` specified and with `startWith`.
   Give it only this exact prompt: `"Read <file> and do what it says."` Omit all
   family context so the reader stays blind to whose record it is.
   - In T3 Code, launch each handout with `delegate_task` (`mode: "async"`),
     passing `startWith` and `model` in `target`.
2. When the reader finishes, run `reader work <reader>` to ingest its answer.
   Leave the scan unread and the answer untouched yourself.

If a handout agent exits without writing an answer, start another on the same
file. After two hours without an answer, Swamp times out the handout and
re-issues the scan later, up to three times.
