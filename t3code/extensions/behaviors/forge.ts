// SPDX-License-Identifier: MIT
/**
 * Links and watches pull requests on T3 Code threads, and writes review guides.
 *
 * T3 Code's other pull request, CI, and issue tools act only for an agent
 * inside one of its threads, so this behavior leaves them out.
 *
 * @module
 */
import { z } from "npm:zod@4";
import { rejectUnknownArguments } from "./_lib/arguments.ts";
import {
  type BehaviorContext,
  callAndStore,
  type DataHandle,
  type MethodResult,
  now,
} from "./_lib/behavior.ts";
import { T3CodeError } from "./_lib/errors.ts";
import { slugify } from "./_lib/prompts.ts";
import { stripUrlCredentials } from "./_lib/redact.ts";
import { JsonObject, type JsonRecord } from "./_lib/schemas.ts";

interface ThreadTarget {
  threadId: string;
}
type Method<Address> = (
  args: ThreadTarget & Address,
  ctx: BehaviorContext,
) => Promise<MethodResult>;

const PullRequest = z.object({
  host: z.string(),
  repository: z.string(),
  number: z.number(),
});
const Numbers = z.array(z.object({
  host: z.string(),
  repository: z.string(),
  numbers: z.array(z.number()),
}));
const LinkResult = PullRequest.extend({
  url: z.string(),
  alreadyLinked: z.boolean(),
});
const UnlinkResult = PullRequest.extend({ wasLinked: z.boolean() });
const LinkManyResult = z.object({
  linked: Numbers,
  alreadyLinked: Numbers,
  linkedCount: z.number(),
  invalidUrls: z.array(z.string()).default([]),
});
const UnlinkManyResult = z.object({
  unlinked: z.array(Numbers.element.extend({ state: z.string() })),
  unlinkedCount: z.number(),
  remaining: z.number(),
});
const ListResult = z.object({
  pullRequests: z.array(PullRequest.extend({
    url: z.string(),
    source: z.string(),
    watching: z.boolean(),
    state: z.string().nullable(),
    title: z.string().nullable(),
    headBranch: z.string().nullable(),
    baseBranch: z.string().nullable(),
    isDraft: z.boolean().nullable(),
    stack: z.object({
      kind: z.string(),
      position: z.number(),
      size: z.number(),
    }).nullable(),
  })),
  chains: z.array(z.object({ kind: z.string(), numbers: z.array(z.number()) })),
  nextCursor: z.string().nullable(),
});
const WatchResult = PullRequest.extend({
  url: z.string(),
  watching: z.boolean(),
  wasWatching: z.boolean(),
  state: z.string().optional(),
  checksState: z.string().optional(),
  snoozedUntil: z.string().optional(),
});
const GuideResult = PullRequest.extend({
  url: z.string(),
  guide: JsonObject.nullable(),
  run: JsonObject.nullable(),
  currentHeadSha: z.string().nullable(),
  stale: z.boolean(),
});
const GuidesResult = z.object({
  guides: z.array(PullRequest.extend({
    url: z.string(),
    outcome: z.enum(["started", "running", "failed"]),
    detail: z.string().nullable(),
  })),
});

/** The ways to name a pull request in a list, with the names T3 Code uses. */
const PullRequestAddress = z.strictObject({
  url: z.url({ protocol: /^https?$/ }).optional().describe(
    "The pull request's web address. A custom host also needs repository and number.",
  ),
  repository: z.string().trim().min(1).optional().describe(
    "Repository, such as owner/name.",
  ),
  number: z.number().int().positive().optional().describe(
    "Pull request number. Needed without a web address.",
  ),
  host: z.string().trim().min(1).optional().describe(
    "Web host of the repository, such as github.com.",
  ),
});
type PullRequestAddress = z.output<typeof PullRequestAddress>;
/**
 * The ways to name a method's one pull request. Swamp fills in an omitted
 * argument from a global argument of the same name, so `url` would become the
 * T3 Code server's address.
 */
type PullRequestArguments = Omit<PullRequestAddress, "url"> & {
  prUrl?: string;
};
/** Arguments of methods about one pull request on one thread. */
const ThreadPullRequest = z.object({
  threadId: z.string().min(1).describe("Thread id, from runner or thread."),
  prUrl: z.url({ protocol: /^https?$/ }).optional().describe(
    "The pull request's web address. A custom host also needs repository and number.",
  ),
  repository: z.string().trim().min(1).optional().describe(
    "Repository, such as owner/name.",
  ),
  number: z.number().int().positive().optional().describe(
    "Pull request number. Needed without a web address.",
  ),
  host: z.string().trim().min(1).optional().describe(
    "Web host of the repository, such as github.com.",
  ),
});

function pullRequestName(
  { host, repository, number }: z.output<typeof PullRequest>,
): string {
  return slugify(`${host}-${repository}-${number}`, 128);
}

/** Give a method's pull request URL the name T3 Code uses. */
function toAddress<A extends PullRequestArguments>(
  { prUrl, ...rest }: A,
): Omit<A, "prUrl"> & { url?: string } {
  return { ...rest, url: prUrl };
}

/** Outside a thread, only a full address names a pull request by itself. */
function assertAddress(
  { url, host, repository, number }: PullRequestAddress,
  urlArgument: "url" | "prUrl",
): void {
  if (url || (host && repository && number)) return;
  throw new T3CodeError(
    `Name each pull request by ${urlArgument}, or by host, repository, and number.`,
  );
}

/** Check that a pull request is named before calling T3 Code. */
function onPullRequest(
  call: Method<PullRequestAddress>,
): Method<PullRequestArguments> {
  return async (args, ctx) => {
    if (!args.prUrl && !args.number) {
      throw new T3CodeError("Set prUrl, or number, to name the pull request.");
    }
    return await call(toAddress(args), ctx);
  };
}

/** What linking or unlinking returns; each reports its own change. */
type LinkChange = z.output<typeof PullRequest> & {
  url?: string;
  alreadyLinked?: boolean;
  wasLinked?: boolean;
};

function storeLink(linked: boolean) {
  return (
    ctx: BehaviorContext,
    result: LinkChange,
    { threadId }: ThreadTarget,
  ): Promise<DataHandle> => {
    const { host, repository, number, url } = result;
    const safeUrl = url === undefined ? null : stripUrlCredentials(url);
    const name = `link-${slugify(threadId)}-${pullRequestName(result)}`;
    return ctx.writeResource("link", name, {
      threadId,
      host,
      repository,
      number,
      url: safeUrl,
      linked,
      changed: linked ? !result.alreadyLinked : result.wasLinked,
      updatedAt: now(),
    });
  };
}

/** Store a result about one thread, stamped with when it was read. */
function storeForThread(spec: string) {
  return (
    ctx: BehaviorContext,
    result: JsonRecord,
    { threadId }: ThreadTarget,
  ): Promise<DataHandle> =>
    ctx.writeResource(spec, `${spec}-${slugify(threadId, 128)}`, {
      threadId,
      ...result,
      updatedAt: now(),
    });
}

function storePullRequests(
  ctx: BehaviorContext,
  result: z.output<typeof ListResult>,
  args: ThreadTarget,
): Promise<DataHandle> {
  const truncated = result.nextCursor !== null;
  return storeForThread("pullRequests")(ctx, { ...result, truncated }, args);
}

async function storeLinks(
  ctx: BehaviorContext,
  result: z.output<typeof LinkManyResult>,
  args: ThreadTarget,
): Promise<DataHandle> {
  const invalidUrls = result.invalidUrls.map(stripUrlCredentials);
  const handle = await storeForThread("links")(
    ctx,
    { ...result, invalidUrls },
    args,
  );
  if (!invalidUrls.length) return handle;
  throw new T3CodeError(
    `These are not pull request URLs: ${
      invalidUrls.join(", ")
    }. The others were linked.`,
  );
}

function storeWatch(
  ctx: BehaviorContext,
  watch: z.output<typeof WatchResult>,
  { threadId }: ThreadTarget,
): Promise<DataHandle> {
  const name = `watch-${slugify(threadId)}-${pullRequestName(watch)}`;
  return ctx.writeResource("watch", name, {
    threadId,
    ...watch,
    updatedAt: now(),
  });
}

function storeGuide(
  ctx: BehaviorContext,
  guide: z.output<typeof GuideResult>,
): Promise<DataHandle> {
  return ctx.writeResource("guide", `guide-${pullRequestName(guide)}`, {
    ...guide,
    updatedAt: now(),
  });
}

async function storeGuideRuns(
  ctx: BehaviorContext,
  { guides }: z.output<typeof GuidesResult>,
): Promise<DataHandle> {
  const handle = await ctx.writeResource("guideRuns", "guide-runs", {
    guides,
    updatedAt: now(),
  });
  const failed = guides.filter(({ outcome }) => outcome === "failed");
  if (!failed.length) return handle;
  throw new T3CodeError(
    `${failed.length} of ${guides.length} guides did not start: ${
      failed.map(({ url, detail }) => `${url}: ${detail}`).join("; ")
    }`,
  );
}

const readGuide = callAndStore(
  "read_pull_request_guide",
  GuideResult,
  storeGuide,
);
const writeGuides = callAndStore(
  "write_pull_request_guides",
  GuidesResult,
  storeGuideRuns,
);

async function readPrGuide(
  args: PullRequestArguments,
  ctx: BehaviorContext,
): Promise<MethodResult> {
  const address = toAddress(args);
  assertAddress(address, "prUrl");
  return await readGuide(address, ctx);
}

async function writePrGuides(
  args: { pullRequests: PullRequestAddress[] },
  ctx: BehaviorContext,
): Promise<MethodResult> {
  for (const address of args.pullRequests) assertAddress(address, "url");
  return await writeGuides(args, ctx);
}

/** Links and watches pull requests, and writes review guides. */
export const behavior = {
  type: "@josh/t3code/forge",
  version: "2026.12.16.1",
  upgrades: [
    {
      toVersion: "2026.12.16.1",
      description: "Version bump, no schema changes",
      upgradeAttributes: <T>(old: T): T => old,
    },
  ],
  globalArguments: z.object({
    transport: z.enum(["auto", "mcp", "cli"]).default("auto").describe(
      "auto uses MCP when url is set and the local t3 command otherwise.",
    ),
    url: z.url({ protocol: /^https?$/ }).optional().describe(
      "MCP endpoint, such as https://t3.example.com/mcp. Use HTTPS outside a trusted network.",
    ),
    token: z.string().regex(/^[\x21-\x7e]+$/).meta({ sensitive: true })
      .optional().describe("MCP bearer token; use a vault reference."),
    environmentId: z.string().min(1).optional().describe(
      "Linked environment to act in. MCP only.",
    ),
    modeLimit: z.string().regex(
      /^(approval-required|auto-accept-edits|auto|full-access)\/(default|plan)$/,
    ).optional().describe(
      "Narrow this client's permissions, such as auto/default. MCP only.",
    ),
    t3Bin: z.string().min(1).optional().describe("Path to the t3 command."),
    baseDir: z.string().min(1).optional().describe(
      "T3 Code data directory for the local t3 command.",
    ),
    timeoutMs: z.number().int().min(1_000).max(2_147_483_647).default(60_000)
      .describe("Limit for each request or command, not for a whole wait."),
    maxResponseBytes: z.number().int().min(1_024).max(1_073_741_824)
      .default(16_777_216).describe("Largest response to accept, in bytes."),
  }),
  resources: {
    link: {
      description: "Whether one pull request is linked to one thread",
      schema: z.object({
        threadId: z.string(),
        ...PullRequest.shape,
        url: z.string().nullable(),
        linked: z.boolean(),
        changed: z.boolean(),
        updatedAt: z.iso.datetime(),
      }),
      lifetime: "infinite",
      garbageCollection: 10,
    },
    links: {
      description: "The latest batch of pull requests linked to one thread",
      schema: z.object({
        threadId: z.string(),
        ...LinkManyResult.shape,
        // The reply's defaults are filled in before it is stored.
        invalidUrls: z.array(z.string()),
        updatedAt: z.iso.datetime(),
      }),
      lifetime: "7d",
      garbageCollection: 10,
    },
    unlinks: {
      description: "The latest batch of pull requests unlinked from one thread",
      schema: z.object({
        threadId: z.string(),
        ...UnlinkManyResult.shape,
        updatedAt: z.iso.datetime(),
      }),
      lifetime: "7d",
      garbageCollection: 10,
    },
    pullRequests: {
      description: "One page of a thread's pull requests, as last seen",
      schema: z.object({
        threadId: z.string(),
        ...ListResult.shape,
        truncated: z.boolean(),
        updatedAt: z.iso.datetime(),
      }),
      lifetime: "7d",
      garbageCollection: 10,
    },
    watch: {
      description: "Whether one thread watches one pull request",
      schema: z.object({
        threadId: z.string(),
        ...WatchResult.shape,
        updatedAt: z.iso.datetime(),
      }),
      lifetime: "infinite",
      garbageCollection: 10,
    },
    guide: {
      description: "One pull request's review guide and its latest run",
      schema: GuideResult.extend({ updatedAt: z.iso.datetime() }),
      lifetime: "infinite",
      garbageCollection: 10,
    },
    guideRuns: {
      description: "The latest batch of review guides requested",
      schema: GuidesResult.extend({ updatedAt: z.iso.datetime() }),
      lifetime: "7d",
      garbageCollection: 10,
    },
  },
  methods: {
    linkPr: {
      description: "Show a pull request beside a thread. MCP only",
      kind: "action",
      arguments: ThreadPullRequest,
      execute: onPullRequest(
        callAndStore("link_pull_request", LinkResult, storeLink(true)),
      ),
    },
    linkPrs: {
      description: "Link several pull requests to a thread. MCP only",
      kind: "action",
      arguments: z.object({
        threadId: z.string().min(1).describe(
          "Thread id, from runner or thread.",
        ),
        urls: z.array(z.string().trim().min(1)).min(1).describe(
          "The pull requests' web addresses.",
        ),
      }),
      execute: callAndStore("link_pull_requests", LinkManyResult, storeLinks),
    },
    unlinkPr: {
      description: "Remove a pull request from a thread. MCP only",
      kind: "action",
      arguments: ThreadPullRequest,
      execute: onPullRequest(
        callAndStore("unlink_pull_request", UnlinkResult, storeLink(false)),
      ),
    },
    unlinkPrs: {
      description:
        "Remove a thread's pull requests by their last known state. MCP only",
      kind: "action",
      arguments: z.object({
        threadId: z.string().min(1).describe(
          "Thread id, from runner or thread.",
        ),
        states: z.array(z.enum(["open", "closed", "merged"])).min(1).describe(
          "Remove pull requests in these states.",
        ),
      }),
      execute: callAndStore(
        "unlink_pull_requests",
        UnlinkManyResult,
        storeForThread("unlinks"),
      ),
    },
    listThreadPrs: {
      description: "List a thread's pull requests in stack order. MCP only",
      kind: "list",
      arguments: z.object({
        threadId: z.string().min(1).describe(
          "Thread id, from runner or thread.",
        ),
        states: z.array(z.enum(["open", "closed", "merged"])).optional()
          .describe("Keep pull requests in these states."),
        cursor: z.string().min(1).optional().describe(
          "nextCursor from the previous page.",
        ),
      }),
      execute: callAndStore(
        "list_thread_pull_requests",
        ListResult,
        storePullRequests,
      ),
    },
    watchPr: {
      description:
        "Wake a thread's agent when a pull request's checks or reviews change. MCP only",
      kind: "action",
      arguments: z.object({
        threadId: z.string().min(1).describe(
          "Thread id, from runner or thread.",
        ),
        prUrl: z.url({ protocol: /^https?$/ }).optional().describe(
          "The pull request's web address. A custom host also needs repository and number.",
        ),
        repository: z.string().trim().min(1).optional().describe(
          "Repository, such as owner/name.",
        ),
        number: z.number().int().positive().optional().describe(
          "Pull request number. Needed without a web address.",
        ),
        host: z.string().trim().min(1).optional().describe(
          "Web host of the repository, such as github.com.",
        ),
        until: z.enum(["checks", "merged"]).optional().describe(
          "How long the thread stays working: until checks finish, or until the merge.",
        ),
      }),
      execute: onPullRequest(
        callAndStore("watch_pull_request", WatchResult, storeWatch),
      ),
    },
    unwatchPr: {
      description: "Stop watching a pull request; it stays linked. MCP only",
      kind: "action",
      arguments: ThreadPullRequest,
      execute: onPullRequest(
        callAndStore("unwatch_pull_request", WatchResult, storeWatch),
      ),
    },
    readPrGuide: {
      description:
        "Record a pull request's review guide, if one exists. MCP only",
      kind: "read",
      arguments: z.object({
        prUrl: z.url({ protocol: /^https?$/ }).optional().describe(
          "The pull request's web address. A custom host also needs repository and number.",
        ),
        repository: z.string().trim().min(1).optional().describe(
          "Repository, such as owner/name.",
        ),
        number: z.number().int().positive().optional().describe(
          "Pull request number. Needed without a web address.",
        ),
        host: z.string().trim().min(1).optional().describe(
          "Web host of the repository, such as github.com.",
        ),
      }),
      execute: readPrGuide,
    },
    writePrGuides: {
      description:
        "Start writing review guides for up to 20 pull requests. Read them with readPrGuide. MCP only",
      kind: "action",
      arguments: z.object({
        pullRequests: z.array(PullRequestAddress).min(1).max(20).describe(
          "Name each by url, or by host, repository, and number.",
        ),
      }),
      execute: writePrGuides,
    },
  },
};
rejectUnknownArguments(behavior);
