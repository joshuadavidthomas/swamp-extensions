// SPDX-License-Identifier: MIT
/** Verify public globalArguments and method argument contracts stay statically readable by Swamp. */
import ts from "npm:typescript@5.9.3";

const modelFiles = [
  "checkpoint.ts",
  "connector.ts",
  "organization.ts",
  "service.ts",
  "sprite.ts",
  "task.ts",
];

type ContractExpression = { label: string; expression: ts.Expression };

function namedProperty(
  object: ts.ObjectLiteralExpression,
  name: string,
): ts.PropertyAssignment {
  const property = object.properties.find((
    item,
  ): item is ts.PropertyAssignment =>
    ts.isPropertyAssignment(item) &&
    (ts.isIdentifier(item.name) || ts.isStringLiteral(item.name)) &&
    item.name.text === name
  );
  if (!property) throw new Error(`Missing literal ${name} property.`);
  return property;
}

function modelObject(source: ts.SourceFile): ts.ObjectLiteralExpression {
  for (const statement of source.statements) {
    if (!ts.isVariableStatement(statement)) continue;
    for (const declaration of statement.declarationList.declarations) {
      if (
        ts.isIdentifier(declaration.name) &&
        declaration.name.text === "model" &&
        declaration.initializer &&
        ts.isObjectLiteralExpression(declaration.initializer)
      ) return declaration.initializer;
    }
  }
  throw new Error("Missing literal model object.");
}

function topLevelConsts(source: ts.SourceFile): Map<string, ts.Expression> {
  const consts = new Map<string, ts.Expression>();
  for (const statement of source.statements) {
    if (!ts.isVariableStatement(statement)) continue;
    for (const declaration of statement.declarationList.declarations) {
      if (ts.isIdentifier(declaration.name) && declaration.initializer) {
        consts.set(declaration.name.text, declaration.initializer);
      }
    }
  }
  return consts;
}

function contractExpressions(
  model: ts.ObjectLiteralExpression,
): ContractExpression[] {
  const expressions: ContractExpression[] = [{
    label: "globalArguments",
    expression: namedProperty(model, "globalArguments").initializer,
  }];
  const methods = namedProperty(model, "methods").initializer;
  if (!ts.isObjectLiteralExpression(methods)) {
    throw new Error("methods must be an object literal.");
  }
  for (const entry of methods.properties) {
    if (
      !ts.isPropertyAssignment(entry) ||
      !ts.isObjectLiteralExpression(entry.initializer)
    ) {
      throw new Error("methods entries must be object literals.");
    }
    const entryName =
      ts.isIdentifier(entry.name) || ts.isStringLiteral(entry.name)
        ? entry.name.text
        : "unknown";
    expressions.push({
      label: `methods.${entryName}.arguments`,
      expression: namedProperty(entry.initializer, "arguments").initializer,
    });
  }
  return expressions;
}

function startsWithZodCall(expression: ts.Expression): boolean {
  let current = expression;
  while (ts.isCallExpression(current)) {
    if (!ts.isPropertyAccessExpression(current.expression)) return false;
    let target: ts.Expression = current.expression.expression;
    while (ts.isPropertyAccessExpression(target)) target = target.expression;
    if (ts.isIdentifier(target) && target.text === "z") return true;
    current = current.expression.expression;
  }
  return false;
}

function directObjectBody(
  expression: ts.Expression,
  consts: Map<string, ts.Expression>,
): ts.ObjectLiteralExpression | null {
  const resolved = ts.isIdentifier(expression)
    ? consts.get(expression.text)
    : expression;
  if (!resolved) return null;
  let current = resolved;
  while (
    ts.isCallExpression(current) &&
    ts.isPropertyAccessExpression(current.expression)
  ) {
    if (
      ts.isIdentifier(current.expression.expression) &&
      current.expression.expression.text === "z" &&
      current.expression.name.text === "object"
    ) {
      const arg = current.arguments[0];
      return arg && ts.isObjectLiteralExpression(arg) ? arg : null;
    }
    current = current.expression.expression;
  }
  return null;
}

const failures: string[] = [];
for (const fileName of modelFiles) {
  const url = new URL(`../extensions/models/${fileName}`, import.meta.url);
  const source = ts.createSourceFile(
    url.pathname,
    await Deno.readTextFile(url),
    ts.ScriptTarget.Latest,
    true,
    ts.ScriptKind.TS,
  );
  const consts = topLevelConsts(source);

  for (const contract of contractExpressions(modelObject(source))) {
    const body = directObjectBody(contract.expression, consts);
    if (!body) {
      failures.push(
        `${fileName} ${contract.label} must be an inline or same-file z.object({...}) schema`,
      );
      continue;
    }
    for (const property of body.properties) {
      if (ts.isSpreadAssignment(property)) {
        failures.push(
          `${fileName} ${contract.label} contains an object spread`,
        );
        continue;
      }
      if (!ts.isPropertyAssignment(property)) {
        failures.push(
          `${fileName} ${contract.label} contains a non-property entry`,
        );
        continue;
      }
      const key =
        ts.isIdentifier(property.name) || ts.isStringLiteral(property.name)
          ? property.name.text
          : "unknown";
      if (!startsWithZodCall(property.initializer)) {
        failures.push(
          `${fileName} ${contract.label}.${key} must start with a direct z.<type>(...) call`,
        );
      }
    }
  }
}

if (failures.length) {
  throw new Error(
    `Model contracts are not statically readable by Swamp:\n${
      failures.join("\n")
    }`,
  );
}
console.log("Verified six statically readable public model contracts.");
