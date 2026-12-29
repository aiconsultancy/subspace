import { render, screen } from "@testing-library/react";
import { describe, expect, it } from "vitest";

import { ChangedLines } from "./ChangedLines.tsx";

function compare(before: string, after: string) {
  render(
    <ChangedLines
      document={{ title: "Plan", content: before }}
      draft={{ title: "Plan", content: after }}
    />,
  );
}

describe("draft changes", () => {
  it("shows a matching line between two edits once as context", () => {
    compare(
      "Start early\nBack up\nStop early",
      "Start late\nBack up\nStop late",
    );
    expect(screen.getByText("Back up")).toBeVisible();
    expect(
      screen.getAllByRole("deletion").map((row) => row.textContent),
    ).toStrictEqual(["− Start early", "− Stop early"]);
    expect(
      screen.getAllByRole("insertion").map((row) => row.textContent),
    ).toStrictEqual(["+ Start late", "+ Stop late"]);
  });

  it("keeps context short even when two edits are far apart", () => {
    const middle = "A\n".repeat(90_000);
    compare(`Start\n${middle}Stop`, `Begin\n${middle}End`);
    expect(screen.getByText(/89996 unchanged lines/u)).toBeVisible();
    expect(screen.getByText("− Stop")).toBeVisible();
    expect(screen.getByText("+ End")).toBeVisible();
  });

  it("reports an omitted comparison rather than presenting a partial one", () => {
    compare("A\n".repeat(9000), "B\n".repeat(9000));
    expect(screen.getByText(/Too many changes to highlight/u)).toBeVisible();
    expect(screen.queryByRole("deletion")).toBeNull();
    expect(screen.queryByRole("insertion")).toBeNull();
  });
});
