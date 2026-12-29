import { screen } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { axe } from "jest-axe";
import { describe, expect, it } from "vitest";

import { CodeBlock } from "./CodeBlock.tsx";
import { renderContent } from "./content-test-render.tsx";
import { Markdown } from "./Markdown.tsx";

const block = () => screen.getByRole("group", { name: "Code block" });

describe("CodeBlock", () => {
  it("wraps a four-tilde patch, toggles it and copies the original text without the gutter", async () => {
    const user = userEvent.setup();

    const patch = [
      "diff --git a/lib.ts b/lib.ts",
      "@@ -18 +18 @@",
      "-old",
      `+<button>PLAT-1 & ${"a".repeat(200)}</button>`,
      "",
    ].join("\n");

    const { container } = await renderContent(
      <Markdown source={`~~~~patch\n${patch}~~~~`} />,
    );

    expect(block().textContent).toBe(patch);
    expect(screen.queryByRole("button", { name: /PLAT-1/u })).toBeNull();
    await user.click(
      screen.getByRole("button", { name: "Wrap", pressed: true }),
    );
    expect(
      screen.getByRole("button", { name: "Wrap", pressed: false }),
    ).toBeVisible();
    await user.click(screen.getByRole("button", { name: "Copy" }));
    await expect(globalThis.navigator.clipboard.readText()).resolves.toBe(
      patch,
    );
    await expect(axe(container)).resolves.toHaveNoViolations();
  });

  it("copies a checkout diff without adding a missing final newline", async () => {
    const user = userEvent.setup();
    const source = "@@ -18 +18 @@\n-\told  \n+\tnew  ";
    await renderContent(<CodeBlock source={source} language="diff" />);
    await user.click(screen.getByRole("button", { name: "Copy" }));
    await expect(globalThis.navigator.clipboard.readText()).resolves.toBe(
      source,
    );
  });
});
