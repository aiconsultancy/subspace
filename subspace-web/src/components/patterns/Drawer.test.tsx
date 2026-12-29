import { render, screen, waitFor } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { useState } from "react";
import { describe, expect, it } from "vitest";

import { Drawer } from "./Drawer.tsx";

/** A page whose button opens a drawer, which can take that button away. */
function Page() {
  const [open, setOpen] = useState(false);
  const [turned, setTurned] = useState(false);

  return (
    <main id="main" tabIndex={-1}>
      {turned ? null : (
        <button
          type="button"
          onClick={() => {
            setOpen(true);
          }}
        >
          New
        </button>
      )}
      <Drawer open={open} onOpenChange={setOpen} title="New issue">
        <button
          type="button"
          onClick={() => {
            setTurned(true);
          }}
        >
          Turn the phone
        </button>
      </Drawer>
    </main>
  );
}

async function openDrawer() {
  render(<Page />);

  await userEvent.click(screen.getByRole("button", { name: "New" }));
  await screen.findByRole("dialog", { name: "New issue" });
}

describe("Drawer", () => {
  it("gives focus back to the control that opened it", async () => {
    await openDrawer();
    await userEvent.keyboard("{Escape}");

    await waitFor(() => {
      expect(screen.getByRole("button", { name: "New" })).toHaveFocus();
    });
  });

  it("focuses the page when that control has gone", async () => {
    await openDrawer();
    await userEvent.click(
      screen.getByRole("button", { name: "Turn the phone" }),
    );
    await userEvent.keyboard("{Escape}");

    await waitFor(() => {
      expect(screen.getByRole("main")).toHaveFocus();
    });
  });
});
