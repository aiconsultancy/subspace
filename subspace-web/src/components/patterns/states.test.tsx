import { render, screen } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { axe } from "jest-axe";
import { describe, expect, it, vi } from "vitest";

import { apiErrorFor } from "@/lib/api/errors.ts";

import { EmptyState } from "./EmptyState.tsx";
import { ProblemState } from "./ProblemState.tsx";
import { ReadOnlyNotice } from "./ReadOnlyNotice.tsx";
import { Skeleton } from "./Skeleton.tsx";

describe("states", () => {
  it("offers to retry a server fault and quotes the reference", async () => {
    const retry = vi.fn<() => void>();

    render(
      <ProblemState
        error={apiErrorFor(500, { title: "Fault", correlationId: "ref-1" })}
        what="projects"
        onRetry={retry}
      />,
    );

    expect(screen.getByRole("alert")).toHaveTextContent("ref-1");
    await userEvent.click(screen.getByRole("button", { name: "Try again" }));
    expect(retry).toHaveBeenCalledTimes(1);
  });

  it("does not offer a retry for something that is not there", () => {
    render(
      <ProblemState
        error={apiErrorFor(404, null)}
        what="issue"
        onRetry={vi.fn<() => void>()}
      />,
    );

    expect(screen.queryByRole("button")).not.toBeInTheDocument();
  });

  it("names loading placeholders", () => {
    render(<Skeleton variant="rows" count={2} label="Loading issues" />);

    expect(screen.getByRole("status")).toHaveAttribute("aria-busy", "true");
    expect(screen.getByText("Loading issues")).toBeInTheDocument();
  });

  it("explains read-only access", () => {
    render(<ReadOnlyNotice initiative="Platform launch" />);

    expect(screen.getByRole("note")).toHaveTextContent(
      "You can view Platform launch.",
    );
  });
});

describe("accessibility", () => {
  it("has no violations", async () => {
    const { container } = render(
      <main>
        <EmptyState heading="No issues">Nothing matches.</EmptyState>
        <Skeleton variant="cards" count={2} />
        <ReadOnlyNotice initiative="Platform launch" />
        <ProblemState error={apiErrorFor(0, null)} what="issues" />
      </main>,
    );

    await expect(axe(container)).resolves.toHaveNoViolations();
  });
});
