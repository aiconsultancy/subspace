import { act, render, screen } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { describe, expect, it } from "vitest";

import { RemoveControl } from "./RemoveControl.tsx";
import { RoleSelect } from "./RoleSelect.tsx";

/** A browser drops focus from a button that is turned off; jsdom keeps it. */
function dropFocus(button: HTMLElement) {
  act(() => {
    button.blur();
  });
}

/** A role confirmed as contributor, saving until `finish`, beside a button. */
async function savingRole() {
  const { promise, resolve } = Promise.withResolvers<string | null>();

  render(
    <>
      <label htmlFor="role">Role</label>
      <RoleSelect
        id="role"
        subject="the role"
        value="viewer"
        onSave={async () => promise}
      >
        <option value="viewer">Viewer</option>
        <option value="contributor">Contributor</option>
      </RoleSelect>
      <button type="button">Next</button>
    </>,
  );

  const role = screen.getByRole("combobox", { name: "Role" });

  await userEvent.selectOptions(role, "Contributor");
  await userEvent.click(screen.getByRole("button", { name: "Change" }));
  dropFocus(screen.getByRole("button", { name: "Change" }));

  return {
    role,
    finish: async (refused: string | null = null) => {
      await act(async () => {
        resolve(refused);
        await promise;
      });
    },
  };
}

describe("a role that is saving", () => {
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
    await finish("Not allowed.");
    expect(screen.getByRole("alert")).toHaveTextContent("Not allowed.");
    expect(role).toHaveValue("contributor");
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

describe("a removal that is saving", () => {
  const row = (busy: boolean) => (
    <RemoveControl name="Noor Haddad" busy={busy} onRemove={() => undefined} />
  );

  it("goes back to its question when it is refused", async () => {
    const { rerender } = render(row(false));
    await userEvent.click(screen.getByRole("button"));
    const remove = screen.getByRole("button", { name: "Remove" });
    await userEvent.click(remove);
    rerender(row(true));
    dropFocus(remove);
    rerender(row(false));
    expect(remove).toHaveFocus();
  });
});
