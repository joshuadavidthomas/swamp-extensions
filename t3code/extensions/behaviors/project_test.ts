// SPDX-License-Identifier: MIT
import { assertEquals, assertRejects } from "jsr:@std/assert@1.0.14";
import { T3CodeError, T3TransportError } from "./_lib/errors.ts";
import { setup } from "./_lib/test_support.ts";
import { behavior } from "./project.ts";

const { methods, resources } = behavior;
const project = {
  id: "project:1",
  title: "Billing",
  workspaceRoot: "/srv/billing",
  repositoryIdentity: {
    canonicalKey: "github.com/acme/billing",
    locator: { remoteUrl: "https://me:hunter2@github.com/acme/billing" },
    webUrl: "https://me:hunter2@github.com/acme/billing",
    provider: "github",
  },
  defaultModelSelection: { instanceId: "codex", model: "m", options: [] },
  scripts: [],
  trackedFolders: [{ path: "/srv/docs", name: "docs" }],
  createdAt: "2026-12-15T00:00:00Z",
  updatedAt: "2026-12-15T00:00:00Z",
  deletedAt: null,
};

Deno.test("methods that return a project store it without credentials", async (t) => {
  const cases = [
    ["read", "t3_project_read", { projectId: "project:1" }],
    ["create", "t3_project_create", { title: "Billing", workspaceRoot: "/b" }],
    ["update", "t3_project_update", {
      projectId: "project:1",
      defaultModelSelection: null,
      archived: false,
    }],
  ] as const;
  for (const [method, tool, args] of cases) {
    await t.step(method, async () => {
      const { ctx, backend, written } = setup({ [tool]: [project] });
      const parsed = methods[method].arguments.parse(args);
      await methods[method].execute(parsed, ctx);
      assertEquals(backend.calls, [{ tool, args }]);
      const [{ name, data }] = written();
      assertEquals(name, "project-project-1");
      const stored = resources.project.schema.parse(data);
      assertEquals(stored.sourceUpdatedAt, project.updatedAt);
      assertEquals(JSON.stringify(data).includes("hunter2"), false);
    });
  }
});

Deno.test("list stores a page and where the next one starts", async () => {
  const { ctx, backend, written } = setup({
    t3_project_list: [{ projects: [project], nextCursor: 100 }],
  });
  await methods.list.execute(methods.list.arguments.parse({}), ctx);
  assertEquals(backend.calls[0].args, { limit: 100 });
  const page = resources.projects.schema.parse(written()[0].data);
  assertEquals([page.nextCursor, page.truncated], [100, true]);
});

Deno.test("delete drops the stored project and records the deletion", async () => {
  const { ctx, backend, written } = setup({ t3_project_delete: [project] });
  const deleted: string[] = [];
  ctx.deleteResource = (name) => {
    deleted.push(name);
    return Promise.resolve();
  };
  await methods.delete.execute({ projectId: "project:1", force: true }, ctx);
  assertEquals(backend.calls[0].args, { projectId: "project:1", force: true });
  assertEquals(deleted, ["project-project-1"]);
  resources.deletion.schema.parse(written()[0].data);
});

Deno.test("clone never stores the credential in its URL", async () => {
  const remoteUrl = "https://token@github.com/acme/billing.git";
  const { ctx, backend, written } = setup({
    t3_project_clone: [{ cwd: "/srv/billing", remoteUrl, repository: null }],
  });
  await methods.clone.execute({ remoteUrl, destinationPath: "/b" }, ctx);
  assertEquals(backend.calls[0].args.remoteUrl, remoteUrl);
  const clone = resources.clone.schema.parse(written()[0].data);
  assertEquals(clone.remoteUrl, "https://github.com/acme/billing.git");
});

Deno.test("listWorktrees needs a thread and stores its branches", async () => {
  assertEquals(methods.listWorktrees.arguments.safeParse({}).success, false);
  const ref = {
    name: "main",
    current: true,
    isDefault: true,
    worktreePath: "/srv/billing",
  };
  const { ctx, written } = setup({
    t3_worktree_list: [{
      refs: [ref],
      isRepo: true,
      hasPrimaryRemote: true,
      nextCursor: null,
      totalCount: 1,
    }],
  });
  await methods.listWorktrees.execute({ threadId: "t-1" }, ctx);
  const [{ name, data }] = written();
  assertEquals(name, "worktrees-t-1");
  const stored = resources.worktrees.schema.parse(data);
  assertEquals([stored.refs, stored.truncated], [[ref], false]);
});

Deno.test("project calls reach a linked environment", async () => {
  const { ctx, backend } = setup({ t3_project_read: [project] }, {
    globals: { environmentId: "env-2" },
  });
  await methods.read.execute({ projectId: "p" }, ctx);
  assertEquals(backend.calls[0].args, {
    projectId: "p",
    environmentId: "env-2",
  });
});

Deno.test("an unreadable reply stores nothing", async () => {
  const { ctx, written } = setup({ t3_project_read: [{ title: "x" }] });
  await assertRejects(
    () => methods.read.execute({ projectId: "p" }, ctx),
    T3TransportError,
    "unexpected result",
  );
  assertEquals(written(), []);
});

Deno.test("a refused command stores nothing", async () => {
  const { ctx, written } = setup({
    t3_project_delete: [() => {
      throw new T3CodeError("not empty");
    }],
  });
  await assertRejects(
    () => methods.delete.execute({ projectId: "p" }, ctx),
    T3CodeError,
    "not empty",
  );
  assertEquals(written(), []);
});
