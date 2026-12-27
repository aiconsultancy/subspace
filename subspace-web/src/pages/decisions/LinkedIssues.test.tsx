import { screen } from "@testing-library/react";
import { assert, describe, expect, it } from "vitest";

import { linkedIssues } from "@/mocks/fixtures/decisions.ts";
import { allRecords, saveRecord } from "@/mocks/handlers/decisions-store.ts";
import { renderApp } from "@/test/render.tsx";

describe("a decision's linked issues", () => {
  it("keep the issue's link and a pull request in its title apart", async () => {
    const record = allRecords().find(
      ({ identifier }) => identifier === "D-00042-PLAT",
    );

    assert(record);
    saveRecord({
      ...record,
      links: [{ ...linkedIssues.plat12, title: "Ship marsh/tracker#43" }],
    });
    await renderApp("/decisions/D-00042-PLAT");

    const pull = await screen.findByRole("link", { name: "marsh/tracker#43" });

    const issue = screen.getByRole("link", {
      name: "PLAT-12: Ship marsh/tracker#43",
    });

    expect(pull).toHaveAttribute(
      "href",
      "https://github.com/marsh/tracker/pull/43",
    );
    expect(issue).toHaveAttribute("href", "/issues/PLAT-12");
    expect(issue).not.toContainElement(pull);
  });
});
