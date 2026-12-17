// SPDX-License-Identifier: MIT
/**
 * Reject argument schemas that Swamp's registry cannot read.
 *
 * Swamp lists a behavior's arguments by scanning its source text, not by
 * running it. It finds an inline `z.object({ ... })`, or one assigned to a
 * constant in the same file, and lists each `name: z.<type>(...)` property. An
 * imported object, a spread, or a property that starts with another name would
 * be missing from the registry. Resource schemas are read at run time only, so
 * they may be shared freely.
 *
 * Run it from an extension's directory.
 */
import ts from "npm:typescript@5.9.3";

const DIRECTORY = "extensions/behaviors";
const behaviorFiles = Array.from(Deno.readDirSync(DIRECTORY))
  .filter(({ isFile, name }) =>
    isFile && name.endsWith(".ts") && !name.endsWith("_test.ts")
  )
  .map(({ name }) => name);

type Constants = ReadonlyMap<string, ts.VariableDeclaration>;
type ContractExpression = { label: string; expression: ts.Expression };

/** A property's name, when the source spells it out. */
function literalName(property: ts.ObjectLiteralElementLike): string {
  const { name } = property;
  return name && (ts.isIdentifier(name) || ts.isStringLiteral(name))
    ? name.text
    : "unknown";
}

function objectLiteral(
  expression: ts.Expression | undefined,
  label: string,
): ts.ObjectLiteralExpression {
  if (expression && ts.isObjectLiteralExpression(expression)) return expression;
  throw new Error(`${label} must be an object literal.`);
}

function namedValue(
  object: ts.ObjectLiteralExpression,
  name: string,
): ts.Expression {
  const property = object.properties.filter(ts.isPropertyAssignment)
    .find((item) => literalName(item) === name);
  if (!property) throw new Error(`Missing literal ${name} property.`);
  return property.initializer;
}

/** The file's top-level `const`/`let` bindings Swamp's regex can see. */
function topLevelConstants(source: ts.SourceFile): Constants {
  const declarations = source.statements
    .filter(ts.isVariableStatement)
    .filter(({ declarationList }) =>
      Boolean(declarationList.flags & (ts.NodeFlags.Const | ts.NodeFlags.Let))
    )
    .flatMap(({ declarationList }) => declarationList.declarations.slice(0, 1));
  return new Map(declarations.map((item) => [item.name.getText(), item]));
}

function methodExpressions(
  methods: ts.ObjectLiteralExpression,
): ContractExpression[] {
  return methods.properties.map((entry) => {
    const label = `methods.${literalName(entry)}`;
    const value = ts.isPropertyAssignment(entry)
      ? entry.initializer
      : undefined;
    return {
      label: `${label}.arguments`,
      expression: namedValue(objectLiteral(value, label), "arguments"),
    };
  });
}

/** The schemas Swamp reads from source text. */
function contractExpressions(constants: Constants): ContractExpression[] {
  const behavior = constants.get("behavior")?.initializer;
  if (behavior) {
    const object = objectLiteral(behavior, "behavior");
    return [
      {
        label: "globalArguments",
        expression: namedValue(object, "globalArguments"),
      },
      ...methodExpressions(
        objectLiteral(namedValue(object, "methods"), "methods"),
      ),
    ];
  }
  // An extension adds lists of methods to a type that has its own arguments.
  const extension = objectLiteral(
    constants.get("extension")?.initializer,
    "behavior or extension",
  );
  const lists = namedValue(extension, "methods");
  if (!ts.isArrayLiteralExpression(lists)) {
    throw new Error("The methods of an extension must be an array literal.");
  }
  return lists.elements.flatMap((methods) =>
    methodExpressions(objectLiteral(resolve(methods, constants), "methods"))
  );
}

/** The fields of a `z.object({ ... })` call, or undefined for anything else. */
function objectFields(
  expression: ts.Expression | undefined,
): ts.ObjectLiteralExpression | undefined {
  if (!expression || !ts.isCallExpression(expression)) return undefined;
  const [fields] = expression.arguments;
  return expression.expression.getText() === "z.object" &&
      fields && ts.isObjectLiteralExpression(fields)
    ? fields
    : undefined;
}

/** Follow a name to its constant; Swamp does not find one with a type. */
function resolve(
  expression: ts.Expression,
  constants: Constants,
): ts.Expression | undefined {
  if (!ts.isIdentifier(expression)) return expression;
  const declaration = constants.get(expression.text);
  return declaration?.type ? undefined : declaration?.initializer;
}

/** Whether a call chain starts at `z.<type>(...)` without generic type arguments. */
function startsAtZod(expression: ts.Expression): boolean {
  let current = expression;
  let innermostCall: ts.CallExpression | undefined;
  while (
    ts.isCallExpression(current) || ts.isPropertyAccessExpression(current)
  ) {
    if (ts.isCallExpression(current)) innermostCall = current;
    current = current.expression;
  }
  return Boolean(
    ts.isCallExpression(expression) &&
      innermostCall &&
      !innermostCall.typeArguments?.length &&
      current.getText() === "z",
  );
}

function isReadable(property: ts.ObjectLiteralElementLike): boolean {
  return ts.isPropertyAssignment(property) &&
    !ts.isComputedPropertyName(property.name) &&
    startsAtZod(property.initializer);
}

/** Say what Swamp could not read in one schema. */
function problems(
  { label, expression }: ContractExpression,
  constants: Constants,
): string[] {
  const fields = objectFields(resolve(expression, constants));
  if (!fields) {
    return [`${label} is not a z.object({ ... }) written in this file`];
  }
  return fields.properties.filter((property) => !isReadable(property))
    .map((property) =>
      `${label} has a property that is not name: z.<type>(...): ${
        property.getText().split("\n")[0]
      }`
    );
}

async function verify(fileName: string): Promise<string[]> {
  const source = ts.createSourceFile(
    fileName,
    await Deno.readTextFile(`${DIRECTORY}/${fileName}`),
    ts.ScriptTarget.Latest,
    true,
    ts.ScriptKind.TS,
  );
  const constants = topLevelConstants(source);
  return contractExpressions(constants)
    .flatMap((contract) => problems(contract, constants))
    .map((problem) => `${fileName} ${problem}`);
}

const failures = (await Promise.all(behaviorFiles.map(verify))).flat();
if (failures.length) {
  throw new Error(
    `Swamp cannot read these argument schemas:\n${failures.join("\n")}`,
  );
}
console.log(
  `Verified the argument schemas of ${behaviorFiles.length} behaviors.`,
);
