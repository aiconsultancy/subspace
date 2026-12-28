import { render, screen } from "@testing-library/react";
import { describe, expect, it } from "vitest";

import { panelHeadingClass } from "./classes.ts";
import { Panel } from "./Panel.tsx";

describe("a panel", () => {
  it("gives its heading every class that a panel's heading has", () => {
    render(<Panel title="To-dos" />);

    expect(screen.getByRole("heading", { name: "To-dos" })).toHaveClass(
      ...panelHeadingClass.split(" "),
    );
  });
});
