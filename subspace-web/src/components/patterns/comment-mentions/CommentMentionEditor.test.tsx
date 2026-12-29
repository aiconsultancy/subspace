import { useState } from "react";

import { screen } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { describe, expect, it } from "vitest";

import { renderWithProviders } from "@/test/render.tsx";
import { createTestServices, signInAs } from "@/test/services.ts";

import { CommentMentionEditor } from "./CommentMentionEditor.tsx";

function Editor() {
  const [value, setValue] = useState("");
  const [readOnly, setReadOnly] = useState(false);

  return (
    <>
      <label htmlFor="comment">Comment</label>
      <CommentMentionEditor
        id="comment"
        project="WEB"
        value={value}
        readOnly={readOnly}
        onChange={setValue}
      />
      <button
        type="button"
        onMouseDown={(event) => {
          // The box keeps the focus.
          event.preventDefault();
        }}
        onClick={() => {
          setReadOnly(true);
        }}
      >
        Send
      </button>
    </>
  );
}

const activeOption = () => screen.getByRole("option", { selected: true });

describe("mentions in a comment", () => {
  it("chooses a person with the arrow keys and Enter, and closes with Escape", async () => {
    const services = createTestServices();
    const user = userEvent.setup();

    await signInAs(services);
    renderWithProviders(<Editor />, services);

    const box = screen.getByRole("textbox", { name: "Comment" });

    await user.type(box, "@");

    const [first, second] = await screen.findAllByRole("option");

    expect(activeOption()).toBe(first);
    await user.keyboard("{ArrowDown}");
    expect(activeOption()).toBe(second);
    await user.keyboard("{ArrowUp}{ArrowUp}");
    expect(activeOption()).toBe(screen.getAllByRole("option").at(-1));

    await user.keyboard("{Escape}");
    expect(screen.queryByRole("option")).toBeNull();
    await user.type(box, "{Backspace}@{Enter}");
    expect(box).toHaveDisplayValue(/^@\S.* $/u);
  });

  it("changes nothing while it is read-only, and keeps the focus", async () => {
    const services = createTestServices();
    const user = userEvent.setup();

    await signInAs(services);
    renderWithProviders(<Editor />, services);

    const box = screen.getByRole("textbox", { name: "Comment" });

    await user.type(box, "@");
    await screen.findAllByRole("option");
    await user.keyboard("{Enter}@");
    expect(screen.getAllByRole("option")).not.toHaveLength(0);

    const written = box.textContent;

    await user.click(screen.getByRole("button", { name: "Send" }));
    expect(screen.queryByRole("option")).toBeNull();
    // Each has a handler of its own: a pick, undo, and a mention as a whole.
    await user.keyboard("{Enter}{Control>}z{/Control}{ArrowLeft}{Backspace}");
    await user.cut();
    expect(box).toHaveTextContent(written, { normalizeWhitespace: false });
    expect(box).toHaveFocus();
  });
});
