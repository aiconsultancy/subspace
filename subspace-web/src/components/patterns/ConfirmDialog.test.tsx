import { render, screen, waitFor } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { useState } from "react";
import { describe, expect, it, vi } from "vitest";

import { ConfirmDialog } from "./ConfirmDialog.tsx";

interface PageProps {
  readonly onClosed: (event: Event) => void;
}

function Page({ onClosed }: PageProps) {
  const [open, setOpen] = useState(false);

  const close = () => {
    setOpen(false);
  };

  return (
    <>
      <button
        type="button"
        onClick={() => {
          setOpen(true);
        }}
      >
        Archive
      </button>
      <input aria-label="Notes" />
      <ConfirmDialog
        open={open}
        question="Archive this project?"
        description="Nobody can add work to it."
        cancel="Cancel"
        confirm="Archive project"
        onCancel={close}
        onConfirm={close}
        onCloseAutoFocus={onClosed}
      />
    </>
  );
}

/** Asks the question, answers it with this button and waits for it to close. */
async function answer(name: string, onClosed: (event: Event) => void) {
  const user = userEvent.setup();
  const closed = vi.fn<(event: Event) => void>(onClosed);

  render(<Page onClosed={closed} />);
  await user.click(screen.getByRole("button", { name: "Archive" }));
  await user.click(await screen.findByRole("button", { name }));
  await waitFor(() => {
    expect(closed).toHaveBeenCalledTimes(1);
  });
}

const notes = () => screen.getByRole("textbox", { name: "Notes" });

describe("focus after a question", () => {
  it.each(["Cancel", "Archive project"])(
    "goes back to what had it after %s",
    async (name) => {
      await answer(name, () => undefined);
      expect(screen.getByRole("button", { name: "Archive" })).toHaveFocus();
    },
  );

  it("stays with what has taken it since", async () => {
    await answer("Cancel", () => {
      notes().focus();
    });
    expect(notes()).toHaveFocus();
  });

  it("is left to a page that handles it", async () => {
    await answer("Cancel", (event) => {
      event.preventDefault();
    });
    expect(document.body).toHaveFocus();
  });
});
