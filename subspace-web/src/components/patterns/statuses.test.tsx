import { render, screen } from "@testing-library/react";
import { axe } from "jest-axe";
import { describe, expect, it } from "vitest";

import { DateText } from "./DateText.tsx";
import { Priority } from "./Priority.tsx";
import { ProgressBar } from "./ProgressBar.tsx";
import { StateIcon } from "./StateIcon.tsx";
import { StatusLozenge } from "./StatusLozenge.tsx";

describe("statuses", () => {
  it("writes statuses in words", () => {
    render(
      <>
        <StatusLozenge kind="project" value="started" />
        <StatusLozenge kind="health" value="atRisk" />
        <StatusLozenge kind="decision" value="somethingNew" />
      </>,
    );

    expect(screen.getByText("Started")).toBeVisible();
    expect(screen.getByText("At risk")).toBeVisible();
    expect(screen.getByText("Something new")).toBeVisible();
  });

  it("names state icons and priorities", () => {
    render(
      <>
        <StateIcon type="started" name="In review" />
        <StateIcon type="completed" />
        <Priority priority={1} />
        <Priority priority={2} showLabel />
      </>,
    );

    expect(screen.getByRole("img", { name: "In review" })).toBeVisible();
    expect(screen.getByRole("img", { name: "Done" })).toBeVisible();
    expect(screen.getByRole("img", { name: "Urgent" })).toBeVisible();
    expect(screen.getByText("High")).toBeVisible();
  });

  it("shows progress as a native progress bar with words", () => {
    render(<ProgressBar done={3} total={4} label="Tasks" />);

    const bar = screen.getByRole("progressbar", { name: "Tasks" });

    expect(bar).toHaveAttribute("aria-valuetext", "3 of 4 done");
    expect(bar).toHaveAttribute("value", "3");
  });

  it("writes dates with a machine-readable time and a dash for none", () => {
    render(
      <>
        <DateText value="2026-03-04T10:00:00Z" />
        <DateText value={null} />
      </>,
    );

    expect(screen.getByText("4 Mar 2026")).toHaveAttribute(
      "datetime",
      "2026-03-04T10:00:00Z",
    );
    expect(screen.getByText("—")).toBeVisible();
  });
});

describe("accessibility", () => {
  it("has no violations", async () => {
    const { container } = render(
      <main>
        <StatusLozenge kind="issue" value="started" />
        <StateIcon type="backlog" />
        <Priority priority={3} showLabel />
        <ProgressBar done={1} total={2} label="Tasks" />
        <DateText value="2026-03-04T10:00:00Z" format="datetime" />
      </main>,
    );

    await expect(axe(container)).resolves.toHaveNoViolations();
  });
});
