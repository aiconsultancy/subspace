import {
  act,
  fireEvent,
  screen,
  waitFor,
  within,
} from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { axe } from "jest-axe";
import { HttpResponse, http } from "msw";
import { describe, expect, it, onTestFinished } from "vitest";

import { issueEvidenceEntry } from "@/mocks/fixtures/issues-evidence.ts";
import {
  entryRoute,
  evidenceList,
  listRoute,
  queryKey,
  screenshot,
} from "@/test/issue-evidence-writes.ts";
import { server } from "@/test/msw-server.ts";
import { renderApp } from "@/test/render.tsx";

import { draftsFor, forgetDraftsFor } from "./evidence-drafts.ts";

async function openDraft(edit = false) {
  const { router, services, unmount } = await renderApp("/issues/PLAT-31");
  const user = userEvent.setup();

  const article = await screen.findByRole(
    "article",
    { name: issueEvidenceEntry.title },
    { timeout: 10_000 },
  );

  const action = edit
    ? within(article).getByRole("button", { name: "Edit" })
    : screen.getByRole("button", { name: "Add evidence" });

  await user.click(action);

  const form = screen.getByRole("form", {
    name: edit ? "Edit evidence" : "Add evidence",
  });

  const notes = within(form).getByRole("textbox", { name: "Notes" });
  fireEvent.change(notes, { target: { value: "A local note" } });

  const leave = async () => {
    await user.click(screen.getByRole("link", { name: "My issues" }));

    const prompt = await screen.findByRole("alertdialog", {
      name: "Leave this page?",
    });

    await user.click(within(prompt).getByRole("button", { name: "Leave" }));
    await waitFor(() => {
      expect(router.state.location.pathname).toBe("/issues/mine");
    });
  };

  const back = async () => {
    await act(async () => {
      router.history.back();
    });
    await screen.findByRole("region", { name: /^Evidence\s*\d+$/u });
  };

  return { services, form, user, leave, back, unmount };
}

describe("Evidence on issue navigation", { timeout: 15_000 }, () => {
  it("resumes unsent notes and screenshots, then discards them on Cancel", async () => {
    const { user, form, leave, back, services } = await openDraft();
    fireEvent.drop(form, {
      dataTransfer: { files: [screenshot("board.png")], types: ["Files"] },
    });
    await leave();
    await back();
    const restored = await screen.findByRole("form", { name: "Add evidence" });
    expect(
      within(restored).getByRole("textbox", { name: "Notes" }),
    ).toHaveValue("A local note");
    expect(within(restored).getByText("board.png")).toBeVisible();
    await user.click(within(restored).getByRole("button", { name: "Cancel" }));
    expect(draftsFor(services).size).toBe(0);
  });

  it("keeps the editor open on Keep editing and clears the draft after saving an edit", async () => {
    const { user, leave, back, services } = await openDraft(true);
    await user.click(screen.getByRole("link", { name: "My issues" }));

    const prompt = await screen.findByRole("alertdialog", {
      name: "Leave this page?",
    });

    await expect(axe(prompt)).resolves.toHaveNoViolations();
    await user.click(
      within(prompt).getByRole("button", { name: "Keep editing" }),
    );
    await leave();
    await back();

    const restored = within(
      await screen.findByRole("form", { name: "Edit evidence" }),
    );

    expect(restored.getByRole("textbox", { name: "Notes" })).toHaveValue(
      "A local note",
    );
    await user.click(restored.getByRole("button", { name: "Save" }));
    await screen.findByText("A local note");
    expect(draftsFor(services).size).toBe(0);
  });

  it("clears only the saved draft when a response arrives after unmount", async () => {
    const { user, services, form, unmount } = await openDraft(true);
    const release = Promise.withResolvers<void>();
    onTestFinished(() => {
      release.resolve();
    });
    server.use(
      http.patch(entryRoute, async () => {
        await release.promise;

        return HttpResponse.json({
          ...issueEvidenceEntry,
          note: "A local note",
          version: issueEvidenceEntry.version + 1,
        });
      }),
    );
    await user.click(within(form).getByRole("button", { name: "Save" }));
    expect(draftsFor(services).size).toBe(1);
    unmount();
    release.resolve();
    await waitFor(() => {
      expect(draftsFor(services).size).toBe(0);
    });
  });

  it("waits for a rejected save and keeps the failed draft", async () => {
    const { user, form, back } = await openDraft(true);
    const release = Promise.withResolvers<void>();
    onTestFinished(() => {
      release.resolve();
    });
    server.use(
      http.patch(entryRoute, async () => {
        await release.promise;

        return new HttpResponse(null, { status: 422 });
      }),
    );
    await user.click(within(form).getByRole("button", { name: "Save" }));
    await user.click(screen.getByRole("link", { name: "My issues" }));

    const prompt = within(
      await screen.findByRole("alertdialog", { name: "Leave this page?" }),
    );

    const leave = prompt.getByRole("button", { name: "Leave" });
    expect(leave).toHaveAttribute("aria-disabled", "true");
    release.resolve();
    await waitFor(() => {
      expect(leave).not.toHaveAttribute("aria-disabled", "true");
    });
    await user.click(leave);
    await waitFor(() => {
      expect(form).not.toBeInTheDocument();
    });
    await back();
    await expect(
      screen.findByRole("textbox", { name: "Notes" }),
    ).resolves.toHaveValue("A local note");
  });

  it("retains the original version for an edit when the entry changed while away", async () => {
    const { user, services, leave, back } = await openDraft(true);
    await leave();

    const latest = {
      ...issueEvidenceEntry,
      note: "Someone else’s note",
      version: issueEvidenceEntry.version + 1,
    };

    const patches: unknown[] = [];
    server.use(
      http.get(listRoute, () => evidenceList(latest)),
      http.patch(entryRoute, async ({ request }) => {
        patches.push(await request.json());

        return HttpResponse.json(
          {
            detail: "The evidence version is stale.",
            currentVersion: latest.version,
          },
          { status: 409 },
        );
      }),
    );
    services.queryClient.removeQueries({ queryKey });
    await back();

    const form = within(
      await screen.findByRole("form", { name: "Edit evidence" }),
    );

    await user.click(form.getByRole("button", { name: "Save" }));
    await form.findByText(/Save again to apply/u);
    expect(patches).toStrictEqual([
      { version: issueEvidenceEntry.version, note: "A local note" },
    ]);
    expect(form.getByRole("textbox", { name: "Notes" })).toHaveValue(
      "A local note",
    );
  });

  it("offers recovery if an entry was removed while away", async () => {
    const { services, leave, back } = await openDraft(true);
    await leave();
    server.use(
      http.get(listRoute, () => evidenceList()),
      http.get(entryRoute, () =>
        HttpResponse.json(
          {
            type: "urn:subspace:problem:evidence-not-found",
            detail: "Evidence not found.",
          },
          { status: 404 },
        ),
      ),
    );
    services.queryClient.removeQueries({ queryKey });
    await back();

    const form = within(
      await screen.findByRole("form", { name: "Edit evidence" }),
    );

    await expect(
      form.findByRole("button", { name: "Add as new evidence" }),
    ).resolves.toBeEnabled();
    expect(form.getByRole("textbox", { name: "Notes" })).toHaveValue(
      "A local note",
    );
  });

  it("forgets the matching draft for a UUID route on access loss", async () => {
    const { services, leave } = await openDraft();
    await leave();
    const store = draftsFor(services);
    const [id] = store.keys();
    expect(store.size).toBe(1);
    forgetDraftsFor(services, String(id).toLowerCase());
    expect(store.size).toBe(0);
  });

  it("forgets the draft if access changes while away", async () => {
    const { services, leave, back } = await openDraft();
    await leave();
    services.accessResets.run();
    await back();
    expect(draftsFor(services).size).toBe(0);
    expect(screen.queryByRole("form", { name: "Add evidence" })).toBeNull();
  });
});
