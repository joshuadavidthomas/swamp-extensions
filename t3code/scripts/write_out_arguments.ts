// SPDX-License-Identifier: MIT
/**
 * Writes shared arguments out in full, for publishing only.
 *
 * Swamp's registry lists a method's arguments by reading the behavior's own
 * file, and cannot follow an import, a spread, or a constant. This replaces
 * each behavior's argument schemas with the same fields spelled out. CI runs it
 * in its own checkout before it publishes; do not commit the result.
 * @module
 */
import ts from "npm:typescript@5.9.3";

type Constants = Map<string, ts.Expression>;
type Fields = Map<string, string>;

/** Where shared arguments are defined, besides the behavior itself. */
const SHARED = ["fields", "schemas", "server"];

async function parse(path: string): Promise<ts.SourceFile> {
  const text = await Deno.readTextFile(path);
  return ts.createSourceFile(path, text, ts.ScriptTarget.Latest, true);
}

function constantsOf(source: ts.SourceFile): Constants {
  return new Map(
    source.statements.filter(ts.isVariableStatement)
      .flatMap(({ declarationList }) => [...declarationList.declarations])
      .flatMap(({ name, initializer }) =>
        initializer ? [[name.getText(), initializer]] : []
      ),
  );
}

class Writer {
  #shared: Constants;
  #all: Constants;

  constructor(shared: Constants, own: Constants) {
    this.#shared = shared;
    this.#all = new Map([...shared, ...own]);
  }

  /** The fields of a schema or of an object that holds some. */
  fields(node: ts.Expression): Fields {
    if (ts.isIdentifier(node)) return this.fields(this.#constant(node));
    if (ts.isObjectLiteralExpression(node)) {
      return new Map(node.properties.flatMap((item) => {
        if (ts.isSpreadAssignment(item)) {
          return [...this.fields(item.expression)];
        }
        if (ts.isPropertyAssignment(item)) {
          return [[item.name.getText(), this.text(item.initializer, true)]];
        }
        throw unsupported(item);
      }));
    }
    if (ts.isPropertyAccessExpression(node) && node.name.text === "shape") {
      return this.fields(node.expression);
    }
    if (
      ts.isCallExpression(node) &&
      ts.isPropertyAccessExpression(node.expression)
    ) {
      const { expression: target, name } = node.expression;
      const [given] = node.arguments;
      if (node.expression.getText() === "z.object") return this.fields(given);
      if (name.text === "extend") {
        return new Map([...this.fields(target), ...this.fields(given)]);
      }
      if (name.text === "omit" && ts.isObjectLiteralExpression(given)) {
        const omitted = given.properties.map((item) => item.name?.getText());
        return new Map(
          [...this.fields(target)].filter(([key]) => !omitted.includes(key)),
        );
      }
    }
    throw unsupported(node);
  }

  /** Source text that starts at `z` and needs nothing from another file. */
  text(node: ts.Node, first = false): string {
    if (ts.isIdentifier(node)) {
      const known = (first ? this.#all : this.#shared).get(node.text);
      return known ? this.text(known, first) : node.text;
    }
    if (ts.isPropertyAccessExpression(node)) {
      const { expression: target, name } = node;
      if (
        ts.isPropertyAccessExpression(target) && target.name.text === "shape"
      ) {
        return this.fields(target).get(name.text)!;
      }
      return `${this.text(target, first)}.${name.text}`;
    }
    if (ts.isPropertyAssignment(node)) {
      return `${node.name.getText()}: ${this.text(node.initializer)}`;
    }
    // Keep the source's own text between the parts.
    const source = node.getSourceFile().text;
    let written = "";
    let end = node.getStart();
    ts.forEachChild(node, (part) => {
      written += source.slice(end, part.getStart()) +
        this.text(part, first && end === node.getStart());
      end = part.getEnd();
    });
    return written + source.slice(end, node.getEnd());
  }

  #constant(node: ts.Identifier): ts.Expression {
    const found = this.#all.get(node.text);
    if (!found) throw unsupported(node);
    return found;
  }
}

const unsupported = (node: ts.Node) =>
  new Error(
    `${node.getSourceFile().fileName}: cannot write out ${node.getText()}`,
  );

/** A behavior's global arguments, then those of its methods. */
function argumentSchemas(source: ts.SourceFile): ts.Expression[] {
  const found: ts.Expression[] = [];
  const visit = (node: ts.Node) => {
    if (
      ts.isPropertyAssignment(node) &&
      ["arguments", "globalArguments"].includes(node.name.getText())
    ) found.push(node.initializer);
    else ts.forEachChild(node, visit);
  };
  const behavior = constantsOf(source).get("behavior");
  if (behavior) visit(behavior);
  return found;
}

/** Rewrite every behavior in a directory in place. */
export async function writeOutArguments(directory: string): Promise<void> {
  const shared: Constants = new Map();
  for (const name of SHARED) {
    const source = await parse(`${directory}/_lib/${name}.ts`);
    constantsOf(source).forEach((value, key) => shared.set(key, value));
  }
  for await (const { isFile, name } of Deno.readDir(directory)) {
    if (!isFile || !name.endsWith(".ts") || name.endsWith("_test.ts")) continue;
    const path = `${directory}/${name}`;
    const source = await parse(path);
    const writer = new Writer(shared, constantsOf(source));
    let text = source.text;
    for (const schema of argumentSchemas(source).reverse()) {
      const fields = [...writer.fields(schema)]
        .map(([field, value]) => `${field}: ${value},\n`).join("");
      text = text.slice(0, schema.getStart()) + `z.object({${fields}})` +
        text.slice(schema.getEnd());
    }
    await Deno.writeTextFile(
      path,
      `// deno-lint-ignore-file no-unused-vars\n${text}`,
    );
  }
}

/**
 * The argument names Swamp will find in a behavior file. It lists each
 * `name: z.<type>(...)` in a `z.object({ ... })`.
 */
export async function listedArguments(path: string): Promise<string[][]> {
  return argumentSchemas(await parse(path)).map((schema) =>
    schema.getText().startsWith("z.object(") && ts.isCallExpression(schema) &&
      ts.isObjectLiteralExpression(schema.arguments[0])
      ? schema.arguments[0].properties.filter((item) =>
        ts.isPropertyAssignment(item) &&
        /^z\s*\.[\w.\s]+\(/.test(item.initializer.getText())
      ).map((item) => item.name!.getText())
      : []
  );
}

if (import.meta.main) {
  await writeOutArguments(
    new URL("../extensions/behaviors", import.meta.url).pathname,
  );
}
