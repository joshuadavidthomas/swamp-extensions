// SPDX-License-Identifier: MIT
/** A fake agent app and a method context that keeps what is stored. @module */
import type { z } from "npm:zod@4";
import { behavior } from "../runner.ts";
import type { BehaviorContext, Globals } from "./operations.ts";
import {
  INFO_PATH,
  type JsonRecord,
  MADE_BY,
  PROTOCOL_VERSION,
} from "./schemas.ts";

/** The fake app's token. */
export const TOKEN = "test-token-0123456789";

/** One request the fake app received. */
export interface AppCall {
  method: string;
  path: string;
  token: string | null;
  body: JsonRecord | undefined;
}

/** Answers a request instead of the app, or lets it through with nothing. */
export type Fault = (
  call: AppCall,
) => Response | undefined | Promise<Response | undefined>;

/** Build a reply as the app does. */
export function appReply(
  body: JsonRecord,
  status = 200,
  protocol = PROTOCOL_VERSION,
): Response {
  return Response.json({ protocol, ...body }, { status });
}

/** Build a failure as the app does. */
export const appError = (status: number, code: string, message = code) =>
  appReply({ error: { code, message } }, status);

/**
 * An app on a real local port. It stores operations by id and answers each one
 * once, however often it is sent. Queued faults answer first, one per request.
 */
export class FakeApp implements AsyncDisposable {
  readonly calls: AppCall[] = [];
  readonly faults: Fault[] = [];
  /** Prompts by operation id: one entry is one model run. */
  readonly prompts = new Map<string, unknown>();
  /** The session each operation was sent to. */
  readonly #sessions = new Map<string, string>();
  /** What a read reports; the default is a finished run. */
  state: JsonRecord = { status: "done", text: "4" };
  /** What reads report once a failed operation was retried. */
  afterRetry: JsonRecord = { status: "done", text: "4" };
  /** What the app says about itself. */
  info: JsonRecord = {
    app: MADE_BY,
    version: "version-1",
    providers: { pi: { defaultModel: "@cf/fake/model" } },
  };
  /** Tokens that came with retries. */
  readonly retries: unknown[] = [];
  /** Messages of each session, as the transcript route returns them. */
  readonly transcripts = new Map<string, JsonRecord[]>();
  /** Sessions that were deleted, with whether changes were discarded. */
  readonly deleted: { session: string; discardChanges: boolean }[] = [];
  readonly #server: Deno.HttpServer<Deno.NetAddr>;

  constructor() {
    this.#server = Deno.serve(
      { hostname: "127.0.0.1", port: 0, onListen: () => {} },
      (request) => this.#answer(request),
    );
  }

  get url(): string {
    return `http://127.0.0.1:${this.#server.addr.port}`;
  }

  /** Received requests with this method. */
  count(method: string): number {
    return this.calls.filter((call) => call.method === method).length;
  }

  async #answer(request: Request): Promise<Response> {
    const url = new URL(request.url);
    const text = await request.text();
    const call: AppCall = {
      method: request.method,
      path: url.pathname + url.search,
      token: request.headers.get("Authorization"),
      body: text ? JSON.parse(text) : undefined,
    };
    this.calls.push(call);
    const fault = await this.faults.shift()?.(call);
    if (fault) return fault;
    if (call.token !== `Bearer ${TOKEN}`) return appError(401, "unauthorized");
    if (url.pathname === INFO_PATH) return appReply(this.info);
    const [session, route, id, action] = url.pathname.split("/").slice(4);
    if (route === "transcript") {
      return appReply({ messages: this.transcripts.get(session) ?? [] });
    }
    if (route === undefined && call.method === "DELETE") {
      const discardChanges = url.searchParams.get("discardChanges") === "true";
      this.deleted.push({ session, discardChanges });
      return appReply({ deleted: true });
    }
    const known = this.prompts.has(id) &&
      (this.#sessions.get(id) ?? session) === session;
    if (action === "retry" && known) {
      const failure = this.state.failure as JsonRecord | undefined;
      if (failure?.reason === "workspace_lost") {
        return appError(409, "workspace_lost", String(failure.message));
      }
      this.retries.push(call.body?.token);
      this.state = this.afterRetry;
      return appReply({
        receipt: { operationId: id, session, accepted: false },
      });
    }
    if (call.body && !action) return this.#submit(session, call.body);
    if (!known) return appError(404, "operation_not_found");
    if (
      action === "abort" &&
      ["queued", "running"].includes(String(this.state.status))
    ) this.state = { status: "unanswered", reason: "aborted" };
    return appReply({ operation: { operationId: id, session, ...this.state } });
  }

  #submit(session: string, { operationId, prompt }: JsonRecord): Response {
    const id = String(operationId);
    const accepted = !this.prompts.has(id);
    if (!accepted && this.prompts.get(id) !== prompt) {
      return appError(409, "operation_conflict");
    }
    this.prompts.set(id, prompt);
    this.#sessions.set(id, session);
    return appReply({ receipt: { operationId, session, accepted } }, 202);
  }

  async [Symbol.asyncDispose](): Promise<void> {
    await this.#server.shutdown();
  }
}

/** Data that outlives one method call, as a Swamp repository does. */
export class Store {
  writes: {
    spec: string;
    name: string;
    data: JsonRecord;
    tags?: Record<string, string>;
  }[] = [];

  /**
   * Go back to what is stored now. Swamp's default datastore commits when a
   * method ends, so this is what a killed process leaves.
   */
  beforeKill(): () => void {
    const committed = [...this.writes];
    return () => {
      this.writes = committed;
    };
  }

  /** Latest data of one resource. */
  latest(name: string): JsonRecord | undefined {
    return this.writes.findLast((write) => write.name === name)?.data;
  }

  /** Every status an operation was stored with. */
  statuses(name: string): unknown[] {
    return this.writes.filter((write) => write.name === `operation-${name}`)
      .map(({ data }) => data.status);
  }

  /** The context a new Swamp process would give a method. */
  context(
    globals: Partial<Globals>,
    signal: AbortSignal = new AbortController().signal,
  ): BehaviorContext & { logs: string[] } {
    const logs: string[] = [];
    const log = (message: string, properties?: JsonRecord) => {
      logs.push(message + JSON.stringify(properties ?? {}));
    };
    return {
      globalArgs: behavior.globalArguments.parse({ token: TOKEN, ...globals }),
      definition: { id: "definition-1", name: "agent" },
      signal,
      logs,
      logger: { info: log, warning: log },
      writeResource: (spec, name, data, options) => {
        const { schema } = behavior
          .resources[spec as keyof typeof behavior.resources];
        // Through JSON, as Swamp stores it.
        const stored = JSON.parse(JSON.stringify(schema.parse(data)));
        this.writes.push({ spec, name, data: stored, tags: options?.tags });
        return Promise.resolve({ name, version: this.writes.length });
      },
      readModelData: (_behavior, spec) => {
        const names = new Set(
          this.writes.filter((write) => write.spec === spec)
            .map(({ name }) => name),
        );
        return Promise.resolve(
          [...names].map((name) => ({ attributes: this.latest(name) })),
        );
      },
    };
  }
}

const { run, submit, wait, review, abort, messages, deleteSession } =
  behavior.methods;

/** Parse arguments as Swamp does, then call the method. */
export const call = {
  run: (args: z.input<typeof run.arguments>, ctx: BehaviorContext) =>
    run.execute(run.arguments.parse(args), ctx),
  submit: (args: z.input<typeof submit.arguments>, ctx: BehaviorContext) =>
    submit.execute(submit.arguments.parse(args), ctx),
  wait: (args: z.input<typeof wait.arguments>, ctx: BehaviorContext) =>
    wait.execute(wait.arguments.parse(args), ctx),
  review: (args: z.input<typeof review.arguments>, ctx: BehaviorContext) =>
    review.execute(review.arguments.parse(args), ctx),
  abort: (args: z.input<typeof abort.arguments>, ctx: BehaviorContext) =>
    abort.execute(abort.arguments.parse(args), ctx),
  messages: (args: z.input<typeof messages.arguments>, ctx: BehaviorContext) =>
    messages.execute(messages.arguments.parse(args), ctx),
  deleteSession: (
    args: z.input<typeof deleteSession.arguments>,
    ctx: BehaviorContext,
  ) => deleteSession.execute(deleteSession.arguments.parse(args), ctx),
};
