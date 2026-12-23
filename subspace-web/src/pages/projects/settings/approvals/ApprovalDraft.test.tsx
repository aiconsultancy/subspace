import { act, screen, waitFor } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { http } from "msw";
import { describe, expect, it } from "vitest";

import { projectKeys } from "@/integrations/projects/keys.ts";
import { problem } from "@/mocks/http.ts";
import { send } from "@/test/mock-requests.ts";
import { server } from "@/test/msw-server.ts";
import { renderApp } from "@/test/render.tsx";

const model = (number: number) =>
  screen.getByRole("textbox", { name: `Model ${number}` });

const button = (name: string) => screen.getByRole("button", { name });
const save = "Save approval settings";
const keep = "Keep my edits";

async function openDraft() {
  const user = userEvent.setup();
  const { services } = await renderApp("/projects/PLAT/settings");
  await waitFor(() => {
    expect(model(1)).toBeEnabled();
  });
  await user.type(model(1), " A");

  const refresh = async (queryKey: readonly string[]) => {
    await act(async () => {
      await services.queryClient.invalidateQueries({ queryKey });
    });
  };

  return { user, refresh };
}

describe("approval drafts", () => {
  it("keeps a model editable across mismatched reads but requires a verified version before reapplying", async () => {
    const { user, refresh } = await openDraft();
    await send("PUT", "/projects/PLAT", { version: 1, name: "Updated name" });
    await refresh(projectKeys.detail("PLAT"));

    const retry = await screen.findByRole("button", {
      name: "Refresh settings",
    });

    expect(button(save)).toBeDisabled();
    expect(button(keep)).toBeDisabled();
    await user.type(model(1), " B");
    expect(model(1)).toHaveValue("Example reviewer A B");
    await user.click(retry);
    await waitFor(() => {
      expect(button(keep)).toBeEnabled();
    });
    await user.click(button(keep));
    expect(button(save)).toBeEnabled();
  });

  it("keeps typing through a catalogue refresh error and blocks saving until recovery", async () => {
    const { user, refresh } = await openDraft();
    server.use(
      http.get("*/api/v1/project-document-types", () =>
        problem(500, "Try again."),
      ),
    );
    await refresh(projectKeys.documentTypes);

    const retry = await screen.findByRole("button", {
      name: "Refresh settings",
    });

    await user.type(model(1), " B");
    expect(model(1)).toHaveValue("Example reviewer A B");
    expect(button(save)).toBeDisabled();
    server.resetHandlers();
    await user.click(retry);
    await waitFor(() => {
      expect(button(save)).toBeEnabled();
    });
    expect(model(1)).toHaveValue("Example reviewer A B");
  });

  it("hides cached model requirements and actions when policy access is revoked", async () => {
    const { refresh } = await openDraft();
    server.use(
      http.get("*/api/v1/projects/PLAT/review-requirements", () =>
        problem(403, "Denied."),
      ),
    );
    await refresh(projectKeys.reviews("PLAT"));
    await screen.findByRole("button", { name: "Refresh settings" });
    expect(screen.queryByRole("button", { name: save })).toBeNull();
    expect(screen.queryByRole("textbox", { name: "Model 1" })).toBeNull();
  });

  it("keeps model identity and directs focus when moving, removing and adding rows", async () => {
    const user = userEvent.setup();
    await renderApp("/projects/PLAT/settings");
    const first = await screen.findByRole("textbox", { name: "Model 1" });
    const second = model(2);
    await user.click(button("Move model 2 up"));
    expect(model(1)).toBe(second);
    expect(second).toHaveFocus();
    await user.click(button("Remove model 1"));
    expect(first).toHaveFocus();
    await user.click(button("Remove model 1"));
    expect(button("Add model")).toHaveFocus();
    await user.click(button("Add model"));
    expect(model(1)).toHaveFocus();
  });
});
