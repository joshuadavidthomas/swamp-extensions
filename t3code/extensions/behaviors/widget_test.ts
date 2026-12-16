// SPDX-License-Identifier: MIT
import { assertEquals, assertRejects } from "jsr:@std/assert@1.0.14";
import { T3TransportError } from "./_lib/errors.ts";
import { setup } from "./_lib/test_support.ts";
import { behavior } from "./widget.ts";

const { methods, resources } = behavior;
const elements = [
  { type: "text", text: "Passed", style: "metric", tone: "success" },
  { type: "gauge", label: "Coverage", value: 0.9, valueText: "90%" },
  { type: "list", items: [{ text: "Ship", done: false }], toggleable: true },
  {
    type: "row",
    items: [{
      type: "button",
      label: "Open",
      action: { type: "url", url: "https://example.com" },
    }],
  },
  {
    type: "button",
    label: "Run",
    action: { type: "runTask", scheduledTaskId: "task-1" },
  },
  { type: "counter", label: "Coffees", value: 2, step: 1 },
];
const widget = {
  id: "widget:1",
  title: "Build",
  elements: [{ type: "future-kind" }],
  createdAt: "2026-12-15T00:00:00Z",
  updatedAt: "2026-12-15T00:00:00Z",
};

Deno.test("set sends every element kind unchanged", async () => {
  const { ctx, backend, written } = setup({
    t3_widget_set: [{ widget, placement: "Saved." }],
  });
  const args = methods.set.arguments.parse({ title: "Build", elements });
  await methods.set.execute(args, ctx);
  assertEquals(backend.calls[0].args, { title: "Build", elements });
  const [{ name, data }] = written();
  assertEquals(name, "widget-widget-1");
  resources.widget.schema.parse(data);
});

Deno.test("content T3 Code would refuse is refused first", () => {
  const button = (action: { type: string; url: string }) => ({
    type: "button",
    label: "x",
    action,
  });
  const bad = [
    [],
    Array(13).fill(elements[0]),
    [{ type: "gauge", label: "x", value: 1.5 }],
    [{ type: "row", items: [elements[2]] }],
    [{ type: "counter", label: "x", value: 0.5 }],
    [button({ type: "url", url: "http://example.com" })],
    [{ type: "text", text: "x".repeat(201) }],
  ];
  for (const elements of bad) {
    const parsed = methods.set.arguments.safeParse({ title: "x", elements });
    assertEquals(parsed.success, false);
  }
});

Deno.test("list and delete record the result", async () => {
  const { ctx, written } = setup({
    t3_widget_list: [{ widgets: [widget] }],
    t3_widget_delete: [{ id: widget.id }],
  });
  const deleted: string[] = [];
  ctx.deleteResource = (name) => {
    deleted.push(name);
    return Promise.resolve();
  };
  await methods.list.execute({}, ctx);
  await methods.delete.execute({ id: widget.id }, ctx);
  const [list, deletion] = written().map(({ data }) => data);
  resources.widgets.schema.parse(list);
  resources.deletion.schema.parse(deletion);
  assertEquals(deleted, ["widget-widget-1"]);
});

Deno.test("an unreadable reply stores nothing", async () => {
  const { ctx, written } = setup({ t3_widget_set: [{ widget: {} }] });
  const args = methods.set.arguments.parse({ title: "Build", elements });
  await assertRejects(
    () => methods.set.execute(args, ctx),
    T3TransportError,
    "unexpected result",
  );
  assertEquals(written(), []);
});
