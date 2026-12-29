import { act, render, screen } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { StrictMode } from "react";
import { describe, expect, it, vi } from "vitest";

import { AppProviders } from "@/app/AppProviders.tsx";
import { apiErrorFor } from "@/lib/api/errors.ts";
import { renderWithProviders } from "@/test/render.tsx";

import { RemoveControl } from "./RemoveControl.tsx";
import { RoleSelect } from "./RoleSelect.tsx";
import { roleOptions } from "./roster.ts";

import type { ApiError } from "@/lib/api/errors.ts";

/** A browser drops focus from a button that is turned off; jsdom keeps it. */
function dropFocus(button: HTMLElement) {
  act(() => {
    button.blur();
  });
}

function roleSelect(onSave: () => Promise<ApiError | null>, disabled = false) {
  return (
    <>
      <label htmlFor="role">Role</label>
      <RoleSelect
        id="role"
        subject="the role"
        value="viewer"
        disabled={disabled}
        stale={false}
        options={roleOptions}
        onSave={onSave}
        explain={(error) => error.message}
      />
      <button type="button">Next</button>
    </>
  );
}

/** A role confirmed as contributor, saving until `finish`, beside a button. */
async function savingRole() {
  const { promise, resolve } = Promise.withResolvers<ApiError | null>();

  const { services, rerender } = renderWithProviders(
    roleSelect(async () => promise),
  );

  const role = screen.getByRole("combobox", { name: "Role" });

  await userEvent.selectOptions(role, "Contributor");
  await userEvent.click(screen.getByRole("button", { name: "Change" }));
  dropFocus(screen.getByRole("button", { name: "Change" }));

  return {
    role,
    turn: (on: boolean) => {
      rerender(
        <AppProviders services={services}>
          {roleSelect(async () => promise, !on)}
        </AppProviders>,
      );
    },
    finish: async (refused: ApiError | null = null) => {
      await act(async () => {
        resolve(refused);
        await promise;
      });
    },
  };
}

describe("a role that appears", () => {
  it("leaves focus alone", () => {
    // In development, React runs every effect twice at first.
    renderWithProviders(
      <StrictMode>{roleSelect(async () => null)}</StrictMode>,
    );
    expect(screen.getByRole("combobox")).toBeEnabled();
    expect(document.body).toHaveFocus();
  });
});

describe("a role that is saving", () => {
  it("has a question that was in the page before it was asked", async () => {
    renderWithProviders(roleSelect(async () => null));
    const said = screen.getByRole("status");
    expect(said).toBeEmptyDOMElement();
    await userEvent.selectOptions(screen.getByRole("combobox"), "Contributor");
    expect(said).toHaveTextContent(
      "Change the role from “Viewer” to “Contributor”?",
    );
    expect(screen.getByRole("group")).toHaveAccessibleName(said.textContent);
  });

  it("cannot be changed, sent again or dropped until its save is over", async () => {
    const { role, finish } = await savingRole();
    expect(role).toBeDisabled();
    expect(screen.getByRole("button", { name: "Change" })).toBeDisabled();
    expect(screen.getByRole("button", { name: "Cancel" })).toBeDisabled();
    await finish();
    expect(role).toBeEnabled();
    expect(role).toHaveFocus();
  });

  it("goes back to its list, with the choice, when it is refused", async () => {
    const { role, finish } = await savingRole();
    await finish(apiErrorFor(403, { detail: "Not allowed." }));
    expect(screen.getByRole("alert")).toHaveTextContent("Not allowed.");
    expect(role).toHaveValue("contributor");
    expect(role).toHaveFocus();
  });

  it("goes back to its list once the row is on again, too", async () => {
    const { role, turn, finish } = await savingRole();
    turn(false);
    await finish(apiErrorFor(403, { detail: "Not allowed." }));
    expect(role).toBeDisabled();
    turn(true);
    expect(role).toHaveFocus();
  });

  it("leaves focus where the person went meanwhile", async () => {
    const { role, finish } = await savingRole();
    await userEvent.click(screen.getByRole("button", { name: "Next" }));
    await finish();
    expect(role).toBeEnabled();
    expect(screen.getByRole("button", { name: "Next" })).toHaveFocus();
    expect(screen.queryByRole("button", { name: "Change" })).toBeNull();
  });
});

describe("a removal", () => {
  const row = (busy: boolean, onRemove = () => undefined) => (
    <>
      <RemoveControl name="Noor Haddad" busy={busy} onRemove={onRemove} />
      <a href="/people">People</a>
    </>
  );

  async function saving() {
    const { rerender } = render(row(false));
    await userEvent.click(screen.getByRole("button"));
    const remove = screen.getByRole("button", { name: "Remove" });
    await userEvent.click(remove);
    rerender(row(true));
    dropFocus(remove);

    return {
      remove,
      refuse: () => {
        rerender(row(false));
      },
    };
  }

  it("goes back to its question when it is refused", async () => {
    const { remove, refuse } = await saving();
    refuse();
    expect(remove).toHaveFocus();
  });

  it("leaves focus where the person went meanwhile", async () => {
    const { refuse } = await saving();
    const link = screen.getByRole("link", { name: "People" });
    link.focus();
    refuse();
    expect(link).toHaveFocus();
  });

  it("is not confirmed by the Enter that asked, still held down", async () => {
    const user = userEvent.setup();
    const onRemove = vi.fn<() => undefined>();
    render(row(false, onRemove));
    screen.getByRole("button", { name: "Remove Noor Haddad" }).focus();
    await user.keyboard("{Enter>6/}");
    expect(screen.getByText("Remove Noor Haddad?")).toBeVisible();
    expect(onRemove).not.toHaveBeenCalled();
    await user.keyboard("{Enter}");
    expect(onRemove).toHaveBeenCalledTimes(1);
  });
});
