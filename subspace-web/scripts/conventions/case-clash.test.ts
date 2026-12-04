import { describe, expect, it } from "vitest";

import { findCaseClashes } from "./case-clash.ts";

describe("findCaseClashes", () => {
  it("reports files that differ only in letter case", () => {
    expect(
      findCaseClashes(["src/pages/Issues.tsx", "src/pages/issues.tsx"]),
    ).toHaveLength(1);
  });

  it("reports folders that differ only in letter case", () => {
    expect(
      findCaseClashes(["src/Pages/a.ts", "src/pages/b.ts"]).map(
        (finding) => finding.file,
      ),
    ).toStrictEqual(["src/pages"]);
  });

  it("accepts distinct paths", () => {
    expect(
      findCaseClashes(["src/pages/IssuesPage.tsx", "src/pages/issue-list.ts"]),
    ).toStrictEqual([]);
  });

  it("finds no clash in this project", async () => {
    const { projectFiles } = await import("./shared.ts");

    expect(findCaseClashes(projectFiles())).toStrictEqual([]);
  });
});
