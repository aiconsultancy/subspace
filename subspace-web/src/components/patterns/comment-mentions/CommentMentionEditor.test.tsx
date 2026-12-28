import { useState } from "react";

import { screen } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { describe, expect, it } from "vitest";

import { renderWithProviders } from "@/test/render.tsx";
import { createTestServices, signInAs } from "@/test/services.ts";

import { CommentMentionEditor } from "./CommentMentionEditor.tsx";

function Editor() {
  const [value, setValue] = useState("");

  return (
    <>
      <label htmlFor="comment">Comment</label>
      <CommentMentionEditor
        id="comment"
        project="WEB"
        value={value}
        onChange={setValue}
      />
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
});
