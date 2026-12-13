import { render, screen } from "@testing-library/react";
import { axe } from "jest-axe";
import { describe, expect, it } from "vitest";

import { Avatar } from "./Avatar.tsx";
import { OwnerAssignee } from "./OwnerAssignee.tsx";
import { PersonChip } from "./PersonChip.tsx";

describe("people", () => {
  it("names avatars, marks agents and shows an empty one as unassigned", () => {
    render(
      <>
        <Avatar name="Ada Kim" />
        <Avatar name="Perseus" kind="agent" />
        <Avatar name={null} />
      </>,
    );

    expect(screen.getByRole("img", { name: "Ada Kim" })).toHaveTextContent(
      "AK",
    );
    expect(screen.getByRole("img", { name: "Perseus, agent" })).toBeVisible();
    expect(screen.getByRole("img", { name: "Unassigned" })).toBeVisible();
  });

  it("writes the person's name in a chip and marks former members", () => {
    render(
      <>
        <PersonChip person={{ name: "Ada Kim" }} />
        <PersonChip person={{ name: "Mei Lin", former: true }} />
        <PersonChip person={null} emptyLabel="Nobody" />
      </>,
    );

    expect(screen.getByText("Ada Kim")).toBeVisible();
    expect(screen.getByText("(former member)", { exact: false })).toBeVisible();
    expect(screen.getByText("Nobody")).toBeVisible();
  });

  it("labels the owner and the assignee", () => {
    render(<OwnerAssignee owner={{ name: "Ada Kim" }} assignee={null} />);

    expect(screen.getByRole("img", { name: "Owner: Ada Kim" })).toBeVisible();
    expect(
      screen.getByRole("img", { name: "Assignee: Unassigned" }),
    ).toBeVisible();
  });
});

describe("accessibility", () => {
  it("has no violations", async () => {
    const { container } = render(
      <main>
        <Avatar name="Ada Kim" />
        <Avatar name="Perseus" kind="agent" size="lg" />
        <PersonChip person={{ name: "Rui Barros" }} />
        <PersonChip person={{ name: "Lynx", kind: "agent" }} />
        <OwnerAssignee owner={{ name: "Ada Kim" }} assignee={null} />
      </main>,
    );

    await expect(axe(container)).resolves.toHaveNoViolations();
  });
});
