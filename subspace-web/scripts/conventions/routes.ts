/**
 * Route files hold route definitions only. They contain no JSX, export
 * nothing but `Route` (and types), and the parts the router loads eagerly
 * (`validateSearch`, `beforeLoad`, `loader`, `head` and the rest) import no
 * module that exports a component. Components arrive only through the
 * code-split properties, so each page loads in its own chunk.
 */
import { existsSync } from "node:fs";
import { dirname, join, normalize } from "node:path";

import { parseSync } from "vite";

import { lineAt, projectRoot } from "./shared.ts";

import type { Finding } from "./shared.ts";

export const routeScope = {
  include: ["src/routes/**/*.{ts,tsx}"],
  exclude: [],
};

/** Route options the router plugin moves into their own chunks. */
export const splitProperties = new Set([
  "component",
  "pendingComponent",
  "errorComponent",
  "notFoundComponent",
]);

interface Node {
  readonly type: string;
  readonly start: number;
  readonly end: number;
  readonly [key: string]: unknown;
}

function isNode(value: unknown): value is Node {
  return (
    typeof value === "object" &&
    value !== null &&
    "type" in value &&
    typeof value.type === "string" &&
    "start" in value &&
    typeof value.start === "number" &&
    "end" in value &&
    typeof value.end === "number"
  );
}

function children(node: Node): Node[] {
  return Object.entries(node).flatMap(([key, value]) => {
    if (key === "parent") return [];

    if (Array.isArray(value)) return value.filter((item) => isNode(item));

    return isNode(value) ? [value] : [];
  });
}

interface Visit {
  readonly node: Node;
  readonly parent: Node | undefined;
}

function walk(root: Node) {
  const visits: Visit[] = [];
  const stack: Visit[] = [{ node: root, parent: undefined }];

  for (let visit = stack.pop(); visit; visit = stack.pop()) {
    visits.push(visit);

    for (const child of children(visit.node))
      stack.push({ node: child, parent: visit.node });
  }

  return visits;
}

function text(value: unknown) {
  return typeof value === "string" ? value : undefined;
}

function nameOf(value: unknown) {
  if (!isNode(value)) return;

  return text(value["name"]) ?? text(value["value"]);
}

function parse(path: string, source: string): Node {
  const result = parseSync(path, source, {
    lang: path.endsWith(".tsx") ? "tsx" : "ts",
  });

  const [error] = result.errors;

  if (error) throw new Error(`${path}: ${error.message}`);

  const program: unknown = result.program;

  if (!isNode(program)) throw new Error(`${path}: the parser gave no program`);

  return program;
}

const pascalCase = /^[A-Z][A-Za-z\d]*$/u;

/** Whether a module source exports a PascalCase value (a component). */
export function exportsComponent(path: string, source: string) {
  if (!path.endsWith(".tsx")) return false;

  return walk(parse(path, source)).some(({ node }) => {
    if (node.type === "ExportDefaultDeclaration") return true;

    if (node.type !== "ExportNamedDeclaration" || node["exportKind"] === "type")
      return false;

    const declaration = node["declaration"];

    const specifiers = Array.isArray(node["specifiers"])
      ? node["specifiers"].filter((item) => isNode(item))
      : [];

    const declared = isNode(declaration)
      ? [
          nameOf(declaration["id"]),
          ...(Array.isArray(declaration["declarations"])
            ? declaration["declarations"].map((item: unknown) =>
                isNode(item) ? nameOf(item["id"]) : undefined,
              )
            : []),
        ]
      : [];

    const named = specifiers.map((item) =>
      item["exportKind"] === "type" ? undefined : nameOf(item["exported"]),
    );

    return [...declared, ...named].some(
      (name) => name !== undefined && pascalCase.test(name),
    );
  });
}

/** Resolves a first-party import to a project path, or nothing. */
export function resolveImport(fromPath: string, specifier: string) {
  let base: string | undefined;

  if (specifier.startsWith("@/")) base = join("src", specifier.slice(2));
  else if (specifier.startsWith("."))
    base = normalize(join(dirname(fromPath), specifier));

  if (base === undefined) return;

  const candidates = [base, `${base}.tsx`, `${base}.ts`];

  return candidates.find((candidate) =>
    existsSync(join(projectRoot, candidate)),
  );
}

interface Binding {
  readonly name: string;
  readonly source: string;
}

function importBindings(program: Node): Binding[] {
  return walk(program).flatMap(({ node }) => {
    if (node.type !== "ImportDeclaration" || node["importKind"] === "type")
      return [];

    const source = nameOf(node["source"]) ?? "";

    const specifiers = Array.isArray(node["specifiers"])
      ? node["specifiers"].filter((item) => isNode(item))
      : [];

    return specifiers.flatMap((specifier) => {
      const name = nameOf(specifier["local"]);

      return specifier["importKind"] === "type" || name === undefined
        ? []
        : [{ name, source }];
    });
  });
}

function isReference(visit: Visit) {
  const { node, parent } = visit;

  if (node.type !== "Identifier" || !parent) return false;

  if (parent.type.startsWith("Import")) return false;

  if (
    (parent.type === "Property" || parent.type === "MemberExpression") &&
    parent["computed"] !== true &&
    (parent["key"] === node || parent["property"] === node)
  )
    return false;

  return true;
}

function splitRanges(visits: readonly Visit[]) {
  return visits.flatMap(({ node }) => {
    const value = node["value"];

    return node.type === "Property" &&
      splitProperties.has(nameOf(node["key"]) ?? "") &&
      isNode(value)
      ? [{ start: value.start, end: value.end }]
      : [];
  });
}

function exportFindings(path: string, source: string, visits: Visit[]) {
  return visits.flatMap(({ node }): Finding[] => {
    const line = lineAt(source, node.start);

    if (node.type === "ExportDefaultDeclaration")
      return [
        { file: path, line, message: "route files have no default export" },
      ];

    if (node.type !== "ExportNamedDeclaration" || node["exportKind"] === "type")
      return [];

    const declaration = node["declaration"];

    if (
      isNode(declaration) &&
      (declaration.type === "TSInterfaceDeclaration" ||
        declaration.type === "TSTypeAliasDeclaration")
    )
      return [];

    const names = [
      ...(isNode(declaration) && Array.isArray(declaration["declarations"])
        ? declaration["declarations"].map((item: unknown) =>
            isNode(item) ? nameOf(item["id"]) : undefined,
          )
        : [isNode(declaration) ? nameOf(declaration["id"]) : undefined]),
      ...(Array.isArray(node["specifiers"])
        ? node["specifiers"].map((item: unknown) =>
            isNode(item) ? nameOf(item["exported"]) : undefined,
          )
        : []),
    ].filter((name) => name !== undefined);

    return names.flatMap((name) =>
      name === "Route"
        ? []
        : [
            {
              file: path,
              line,
              message: `route files export only Route; move "${name}" to src/pages or src/lib`,
            },
          ],
    );
  });
}

/** Reads a first-party module; tests pass their own reader. */
export type ModuleReader = (path: string) => string;

export function checkRouteFile(
  path: string,
  source: string,
  readModule: ModuleReader,
): Finding[] {
  const program = parse(path, source);
  const visits = walk(program);

  const jsx = visits
    .filter(
      ({ node }) => node.type === "JSXElement" || node.type === "JSXFragment",
    )
    .map(({ node }) => ({
      file: path,
      line: lineAt(source, node.start),
      message: "route files contain no JSX; put the component in src/pages",
    }));

  const ranges = splitRanges(visits);
  const references = visits.filter((visit) => isReference(visit));
  const eager: Finding[] = [];

  for (const binding of importBindings(program)) {
    const target = resolveImport(path, binding.source);

    if (target === undefined || !exportsComponent(target, readModule(target)))
      continue;

    const outside = references.find(
      ({ node }) =>
        nameOf(node) === binding.name &&
        !ranges.some(
          ({ start, end }) => node.start >= start && node.end <= end,
        ),
    );

    if (outside)
      eager.push({
        file: path,
        line: lineAt(source, outside.node.start),
        message: `"${binding.name}" comes from ${target}, which exports a component, and is used outside ${[...splitProperties].join("/")}; that would pull the component into the eager route chunk`,
      });
  }

  return [
    ...jsx.slice(0, 1),
    ...exportFindings(path, source, visits),
    ...eager,
  ];
}
