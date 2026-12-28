/** Run a command the owner chose. It gets input on stdin, never in a shell. */
export async function runCommand(
  [program, ...args]: string[],
  { input = "", cwd, signal, minutes }: {
    input?: string;
    cwd?: string;
    signal: AbortSignal;
    minutes: number;
  },
): Promise<{ code: number; out: string; err: string }> {
  // swamp-quality-ignore deno-command
  const child = new Deno.Command(program, {
    args,
    cwd,
    stdin: "piped",
    stdout: "piped",
    stderr: "piped",
    signal: AbortSignal.any([signal, AbortSignal.timeout(minutes * 60_000)]),
  }).spawn();
  const output = child.output();
  const stdin = child.stdin.getWriter();
  // A command may ignore its input and be gone before we have written it.
  try {
    await stdin.write(new TextEncoder().encode(input));
    await stdin.close();
  } catch (error) {
    if (
      !(error instanceof Deno.errors.BrokenPipe) &&
      !(error instanceof Error && /closed|broken pipe/i.test(error.message))
    ) {
      throw error;
    }
  } finally {
    stdin.releaseLock();
  }
  const { code, stdout, stderr } = await output;
  const text = (bytes: Uint8Array) => new TextDecoder().decode(bytes).trim();
  return { code, out: text(stdout), err: text(stderr) };
}
