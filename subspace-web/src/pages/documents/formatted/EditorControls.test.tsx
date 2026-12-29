import { fireEvent, render, screen } from "@testing-library/react";
import { userEvent } from "@testing-library/user-event";
import { axe } from "jest-axe";
import { TextSelection } from "prosemirror-state";
import { EditorView } from "prosemirror-view";
import { describe, expect, it, vi } from "vitest";

import { actions, createState } from "./commands.ts";
import { FormattedEditor } from "./FormattedEditor.tsx";
import { changeLink, linkAddress, linkTarget } from "./links.ts";
import { printDocument } from "./markdown.ts";

const button = (name: string) => screen.getByRole("button", { name });

describe("Formatted editor controls", () => {
  it("creates and switches a list without losing emphasis", () => {
    const change = vi.fn<(text: string) => void>();
    render(<FormattedEditor value="One **item**" onChange={change} />);
    fireEvent.click(button("Bullet list"));
    expect(change).toHaveBeenLastCalledWith("* One **item**");
    fireEvent.click(button("Numbered list"));
    expect(change).toHaveBeenLastCalledWith("1. One **item**");
  });

  it("wraps multiple paragraphs as separate items and toggles them back", () => {
    let state = createState("Read\n\nWrite");
    state = state.apply(
      state.tr.setSelection(TextSelection.create(state.doc, 1, 12)),
    );
    const action = actions.find(([name]) => name === "Bullet list")?.[1];

    const run = () =>
      action?.(state, (transaction) => {
        state = state.apply(transaction);
      });

    run();
    expect(printDocument(state.doc)).toBe("* Read\n* Write");
    run();
    expect(printDocument(state.doc)).toBe("Read\n\nWrite");
  });

  it("splits a list item with Enter", () => {
    const change = vi.fn<(text: string) => void>();
    render(<FormattedEditor value="1. One" onChange={change} />);
    fireEvent.keyDown(screen.getByRole("textbox"), {
      key: "Enter",
      keyCode: 13,
    });
    expect(screen.getAllByRole("listitem")).toHaveLength(2);
  });

  it("leaves shortcuts with additional modifiers alone", () => {
    render(
      <FormattedEditor
        value="Body"
        onChange={vi.fn<(text: string) => void>()}
      />,
    );
    const editor = screen.getByRole("textbox");
    fireEvent.keyDown(editor, { key: "K", ctrlKey: true, shiftKey: true });
    fireEvent.keyDown(editor, { key: "k", metaKey: true, altKey: true });
    expect(screen.queryByRole("dialog")).toBeNull();
  });

  it("opens the address field by keyboard, validates the address and edits the whole link", async () => {
    const user = userEvent.setup();
    const change = vi.fn<(text: string) => void>();
    render(<FormattedEditor value="[Read **this**](/old)" onChange={change} />);
    const editor = screen.getByRole("textbox");
    fireEvent.keyDown(editor, { key: "k", ctrlKey: true });
    const address = screen.getByRole("textbox", { name: "Link address" });
    expect(address).toHaveValue("/old");
    await expect(axe(document.body)).resolves.toHaveNoViolations();
    await user.clear(address);
    await user.type(address, "data:text/plain,abc{Enter}");
    expect(screen.getByRole("alert")).toHaveTextContent(
      "Enter a valid link address.",
    );

    await user.clear(address);
    await user.type(address, "/new{Enter}");
    expect(change).toHaveBeenLastCalledWith("[Read **this**](/new)");
    await user.click(button("Link"));
    await user.click(button("Remove link"));
    expect(change).toHaveBeenLastCalledWith("Read **this**");
  });

  it("inserts the address at an empty cursor and cancels editing when locked", async () => {
    const user = userEvent.setup();
    const change = vi.fn<(text: string) => void>();
    const { rerender } = render(<FormattedEditor value="" onChange={change} />);
    await user.click(button("Link"));
    await user.type(
      screen.getByRole("textbox", { name: "Link address" }),
      "/issues/PLAT-4{Enter}",
    );
    const result = "[/issues/PLAT-4](/issues/PLAT-4)";
    expect(change).toHaveBeenLastCalledWith(result);
    await user.click(button("Link"));
    rerender(<FormattedEditor value={result} onChange={change} disabled />);
    rerender(<FormattedEditor value={result} onChange={change} />);
    expect(screen.queryByRole("dialog")).toBeNull();
  });

  it("keeps the selection while applying a link and ignores a stale range", () => {
    const view = new EditorView(null, {
      state: createState("Read the manual today"),
    });

    try {
      view.dispatch(
        view.state.tr.setSelection(TextSelection.create(view.state.doc, 6, 16)),
      );
      changeLink(linkTarget(view), "/manual");
      expect(printDocument(view.state.doc)).toBe(
        "Read [the manual](/manual) today",
      );
      const target = linkTarget(view);
      view.updateState(createState("A replacement"));
      changeLink(target, null);
      expect(printDocument(view.state.doc)).toBe("A replacement");
    } finally {
      view.destroy();
    }
  });

  it("keeps the draft intact on cancel or whilst locked", async () => {
    const user = userEvent.setup();
    const change = vi.fn<(text: string) => void>();

    const { rerender } = render(
      <FormattedEditor value="Text" onChange={change} />,
    );

    await user.click(button("Link"));
    await user.keyboard("{Escape}");
    expect(screen.queryByRole("dialog")).toBeNull();
    rerender(<FormattedEditor value="Text" onChange={change} disabled />);
    expect(button("Link")).toBeDisabled();
    expect(button("Bullet list")).toBeDisabled();
    expect(change).not.toHaveBeenCalled();
  });

  it("accepts app and web targets that can be written as Markdown", () => {
    expect(linkAddress("https://example.test/a b")).toBe(
      "https://example.test/a%20b",
    );
    expect(linkAddress("#notes")).toBe("#notes");

    for (const address of [
      "",
      "data:text/html,test",
      "//example.test",
      "/invalid path",
    ]) {
      expect(linkAddress(address)).toBeNull();
    }
  });
});
