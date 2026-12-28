import { blockIn } from "./saved_search.ts";
import { type HTMLElement, parse } from "npm:node-html-parser@9.0.23";

/** A page to pick things out of. Its scripts and styles are never what we want. */
export function page(html: string): HTMLElement {
  const root = parse(html.replace(/^\s*<!doctype[^>]*>/i, ""), {
    comment: false,
  });
  for (const node of root.querySelectorAll("script, style, noscript, svg")) {
    node.remove();
  }
  return root;
}

/** An element's words on one line. Empty when it isn't there. */
export const words = (node: HTMLElement | null | undefined): string =>
  (node?.structuredText ?? "").replace(/\s+/g, " ").trim();

/** An element's words, one per line as they stand on the page. */
export const lines = (node: HTMLElement | null | undefined): string[] =>
  (node?.structuredText ?? "").split("\n")
    .map((l) => l.replace(/\s+/g, " ").trim()).filter(Boolean);

/** Rows of a table whose cells say which column they are, by that name. */
export const labelled = (row: HTMLElement): Record<string, string> =>
  Object.fromEntries(
    row.querySelectorAll("td[data-label]").map((cell) => [
      cell.getAttribute("data-label")!,
      words(cell),
    ]),
  );

/** A number as people write it: 1,234. */
export const count = (text: string | undefined): number | null =>
  text === undefined ? null : Number(text.replaceAll(",", ""));

/**
 * The value a form's menu has for what someone asked for, such as a county. A
 * site given one it doesn't know may just answer that it has nothing.
 */
export function choose(
  root: HTMLElement,
  menu: string,
  asked: string,
): string {
  const plain = (text: string) =>
    text.toLowerCase().replace(/\b(county|co|city of)\b/g, "")
      .replace(/[^a-z0-9]+/g, " ").trim();
  const offered = root.querySelectorAll(`select[name="${menu}"] option`)
    .map((o) => ({
      value: o.getAttribute("value") ?? words(o),
      name: words(o),
    }))
    .filter((o) => o.value && !/^(--|all\b)/i.test(o.name));
  const found =
    offered.find((o) => o.name.toLowerCase() === asked.toLowerCase().trim()) ??
      offered.find((o) => plain(o.name) === plain(asked));
  if (!found) {
    throw new Error(
      offered.length === 0
        ? `The site's form no longer has a menu called ${menu}.`
        : `The site has no "${asked}". It offers: ${
          offered.map((o) => o.name).join(", ")
        }`,
    );
  }
  return found.value;
}

/**
 * What a site said, if this is a page to sign in or prove you are a person. Some
 * send one as if all were well. Most real pages have a sign-in link too, so only
 * the title counts, or a page with next to nothing else on it.
 */
export function guardIn(
  { title, text }: { title: string; text: string },
): string | null {
  const short = text.length < 500 ? ` ${text}` : "";
  return blockIn(title + short);
}
export const guardOn = (html: string): string | null => {
  const root = page(html);
  return guardIn({
    title: words(root.querySelector("title")),
    text: words(root),
  });
};
