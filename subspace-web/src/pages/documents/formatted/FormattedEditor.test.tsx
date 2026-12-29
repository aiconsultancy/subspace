import { fireEvent, render, screen } from "@testing-library/react";
import { axe } from "jest-axe";
import { describe, expect, it, vi } from "vitest";
import { FormattedEditor } from "./FormattedEditor.tsx";
import { parseDocument, printDocument } from "./markdown.ts";

describe("Formatted document editing", () => {
  it("keeps source untouched on open and never renders active content", async () => {
    const value =
      "# Notes\r\n\r\n<script>unsafe()</script>\r\n\r\n![Plot](https://example.test/plot) [details](https://example.test/)";

    const change = vi.fn<(text: string) => void>();

    const { container } = render(
      <FormattedEditor value={value} onChange={change} />,
    );

    const editor = screen.getByRole("textbox", { name: "Formatted content" });
    expect(editor).toHaveTextContent("<script>unsafe()</script>");
    expect(editor).toHaveTextContent("[Image: Plot]");
    expect(editor.querySelector("script, img[src], a")).toBeNull();
    expect(change).not.toHaveBeenCalled();
    await expect(axe(container)).resolves.toHaveNoViolations();
  });

  it("preserves table alignment, escaped pipes and private media across edits", () => {
    const source =
      "| Kind | Count |\n| :-- | --: |\n| A \\| B with `a \\| b` | **3** |\n\n![Map](subspace-media:123)";

    const doc = parseDocument(source);
    expect(doc.firstChild?.type.name).toBe("table");
    expect(doc.textContent).toContain("A | B");
    const printed = printDocument(doc);
    expect(printed).toContain("| :--- | ---: |");
    expect(printed).toContain("![Map](subspace-media:123)");
    expect(parseDocument(printed).eq(doc)).toBe(true);
  });

  it("uses only plain text from paste and resets undo on an external replacement", () => {
    const change = vi.fn<(text: string) => void>();

    const { rerender } = render(
      <FormattedEditor value="Body" onChange={change} />,
    );

    const editor = screen.getByRole("textbox");

    const paste = () =>
      fireEvent.paste(editor, {
        clipboardData: {
          getData: (type: string) =>
            new Map([
              ["text/plain", "Next "],
              ["text/html", "<img src=x>"],
            ]).get(type),
        },
      });

    paste();
    expect(change).toHaveBeenLastCalledWith("Next Body");
    rerender(<FormattedEditor value="Restored" onChange={change} />);
    fireEvent.click(screen.getByRole("button", { name: "Undo" }));
    expect(editor).toHaveTextContent("Restored");
    rerender(<FormattedEditor value="Restored" onChange={change} disabled />);
    expect(editor).toHaveAttribute("contenteditable", "false");
    expect(screen.getByRole("button", { name: "Bold" })).toBeDisabled();
    paste();
    expect(change).toHaveBeenCalledTimes(1);
  });
});
