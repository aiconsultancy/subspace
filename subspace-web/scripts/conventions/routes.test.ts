import { describe, expect, it } from "vitest";

import { checkRouteFile, exportsComponent } from "./routes.ts";

const modules: Record<string, string> = {
  "src/pages/issues/IssuesPage.tsx":
    "export function IssuesPage() { return null; }",
  "src/lib/page-title.ts":
    "export function titleHead(title: string) { return { title }; }",
};

function read(path: string) {
  const source = modules[path];

  if (source === undefined) throw new Error(`no fixture for ${path}`);

  return source;
}

function messages(source: string) {
  return checkRouteFile("src/routes/_shell/issues/index.tsx", source, read).map(
    (finding) => finding.message,
  );
}

const header = [
  'import { createFileRoute } from "@tanstack/react-router";',
  'import { titleHead } from "@/lib/page-title.ts";',
  'import { IssuesPage } from "@/pages/issues/IssuesPage.tsx";',
].join("\n");

describe("checkRouteFile", () => {
  it("accepts a component used only in a split property", () => {
    expect(
      messages(
        `${header}\nexport const Route = createFileRoute("/_shell/issues/")({ head: () => titleHead("Issues"), component: IssuesPage });`,
      ),
    ).toStrictEqual([]);
  });

  it("rejects a component module used by an eager property", () => {
    const [message] = messages(
      `${header}\nexport const Route = createFileRoute("/_shell/issues/")({ loader: () => IssuesPage, component: IssuesPage });`,
    );

    expect(message).toContain(
      '"IssuesPage" comes from src/pages/issues/IssuesPage.tsx',
    );
  });

  it("rejects exports other than Route but allows types", () => {
    expect(
      messages(
        `${header}\nexport interface Search { readonly q?: string }\nexport const helper = 1;\nexport const Route = createFileRoute("/_shell/issues/")({ component: IssuesPage });`,
      ),
    ).toStrictEqual([
      'route files export only Route; move "helper" to src/pages or src/lib',
    ]);
  });

  it("rejects JSX in a route file", () => {
    expect(
      messages(
        `${header}\nexport const Route = createFileRoute("/_shell/issues/")({ component: () => <IssuesPage /> });`,
      ),
    ).toStrictEqual([
      "route files contain no JSX; put the component in src/pages",
    ]);
  });
});

describe("exportsComponent", () => {
  it("treats a .tsx module with a PascalCase value export as a component module", () => {
    expect(
      exportsComponent("src/a.tsx", "export const Panel = () => null;"),
    ).toBe(true);
    expect(
      exportsComponent("src/a.tsx", "export default function a() {}"),
    ).toBe(true);
  });

  it("ignores type exports, camelCase values and .ts modules", () => {
    expect(
      exportsComponent(
        "src/a.tsx",
        "export type Props = {}; export const panel = 1;",
      ),
    ).toBe(false);
    expect(exportsComponent("src/a.ts", "export const Panel = 1;")).toBe(false);
  });
});
