import { fireEvent, render, screen, waitFor } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { Suspense, lazy, useState } from "react";
import { describe, expect, it, vi } from "vitest";

import { ConfirmDialog } from "./ConfirmDialog.tsx";
import { Drawer } from "./Drawer.tsx";

import type { ReactNode } from "react";

interface PageProps {
  readonly onClosed?: (event: Event) => void;
  /** Takes the place of the button that asked, once confirmed. */
  readonly after?: ReactNode;
}

const leaveFocus = () => undefined;

function Page({ onClosed = leaveFocus, after }: PageProps) {
  const [open, setOpen] = useState(false);
  const [confirmed, setConfirmed] = useState(false);

  return (
    <>
      {confirmed && after !== undefined ? (
        after
      ) : (
        <button
          type="button"
          onClick={() => {
            setOpen(true);
          }}
        >
          Archive
        </button>
      )}
      <input aria-label="Notes" />
      <ConfirmDialog
        open={open}
        question="Archive this project?"
        description="Nobody can add work to it."
        cancel="Cancel"
        confirm="Archive project"
        onCancel={() => {
          setOpen(false);
        }}
        onConfirm={() => {
          setConfirmed(true);
        }}
        onCloseAutoFocus={onClosed}
      />
    </>
  );
}

const opener = () => screen.getByRole("button", { name: "Archive" });

/** Answers the open question with this button. */
async function press(name: string) {
  await userEvent.click(await screen.findByRole("button", { name }));
}

/** Asks the question, answers it with this button and waits for it to close. */
async function answer(name: string, onClosed: (event: Event) => void) {
  const closed = vi.fn<(event: Event) => void>(onClosed);

  render(<Page onClosed={closed} />);
  await userEvent.click(opener());
  await press(name);
  await waitFor(() => {
    expect(closed).toHaveBeenCalledTimes(1);
  });
}

const notes = () => screen.getByRole("textbox", { name: "Notes" });

describe("focus after a question", () => {
  it.each(["Cancel", "Archive project"])(
    "goes back to what had it after %s",
    async (name) => {
      await answer(name, leaveFocus);
      expect(opener()).toHaveFocus();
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

function renderInMain(after: ReactNode) {
  render(
    <main id="main" tabIndex={-1}>
      <Page after={after} />
    </main>,
  );
}

describe("focus after a question whose button cannot take it", () => {
  it.each([
    [
      "is off",
      <button key="off" type="button" disabled>
        Archive
      </button>,
    ],
    ["is gone", null],
  ])("goes to the page when the button %s", async (_, after) => {
    renderInMain(after);
    await userEvent.click(opener());
    await press("Archive project");
    await waitFor(() => {
      expect(screen.getByRole("main")).toHaveFocus();
    });
  });

  it("goes to the page when nothing had it", async () => {
    renderInMain(null);
    // Unlike a person's click, this does not move focus.
    fireEvent.click(opener());
    await press("Cancel");
    await waitFor(() => {
      expect(screen.getByRole("main")).toHaveFocus();
    });
  });

  it("goes on to a field that takes it later", async () => {
    const loaded = Promise.withResolvers<{ default: () => ReactNode }>();
    const LaterField = lazy(async () => loaded.promise);

    renderInMain(
      <Suspense fallback={null}>
        <LaterField />
      </Suspense>,
    );
    await userEvent.click(opener());
    await press("Archive project");
    await waitFor(() => {
      expect(screen.getByRole("main")).toHaveFocus();
    });
    loaded.resolve({
      default: () => (
        <input aria-label="Title" ref={(field) => field?.focus()} />
      ),
    });
    await expect(
      screen.findByRole("textbox", { name: "Title" }),
    ).resolves.toHaveFocus();
  });

  it("stays in a drawer over the page", async () => {
    const closed = vi.fn<(event: Event) => void>();

    render(
      <>
        <main id="main" tabIndex={-1} />
        <Drawer open title="Settings" onOpenChange={() => undefined}>
          <Page after={null} onClosed={closed} />
        </Drawer>
      </>,
    );
    await userEvent.click(opener());
    await press("Archive project");
    await waitFor(() => {
      expect(closed).toHaveBeenCalledTimes(1);
    });
    expect(screen.getByRole("main", { hidden: true })).not.toHaveFocus();
  });
});
