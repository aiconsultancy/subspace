import { render, screen } from "@testing-library/react";
import { axe } from "jest-axe";
import { describe, expect, it } from "vitest";

import { AccessSteps } from "./AccessSteps.tsx";
import { signedInTitle } from "./sign-in-methods.ts";

describe("the waiting page's steps", () => {
  it("names how the person signed in", () => {
    expect(signedInTitle("entra")).toBe("Signed in with Microsoft");
    expect(signedInTitle("workos")).toBe("Signed in with single sign-on");
    expect(signedInTitle("pairing")).toBe("Signed in on this paired browser");
    expect(signedInTitle("dev")).toBe("Signed in");
    expect(signedInTitle(null)).toBe("Signed in");
  });

  it("marks the first step done and the second current", async () => {
    const { container } = render(
      <AccessSteps who="Ada Kim (ada.kim@example.test)" provider="entra" />,
    );

    const steps = screen.getAllByRole("listitem");

    expect(steps[0]).toHaveTextContent(
      "Signed in with Microsoft (done)Ada Kim (ada.kim@example.test)",
    );
    expect(steps[1]).toHaveAttribute("aria-current", "step");
    await expect(axe(container)).resolves.toHaveNoViolations();
  });
});
