import { act, fireEvent, screen, waitFor } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { HttpResponse, http } from "msw";
import { describe, expect, it, onTestFinished, vi } from "vitest";

import { issueKeys } from "@/integrations/issues/keys.ts";
import { issueEvidenceEntry } from "@/mocks/fixtures/issues-evidence.ts";
import { server } from "@/test/msw-server.ts";
import { renderWithProviders } from "@/test/render.tsx";
import { createTestServices, signInAs } from "@/test/services.ts";

import { IssueEvidenceForm } from "./IssueEvidenceForm.tsx";

const issue = { identifier: "PLAT-31", id: issueEvidenceEntry.issueId };
const listRoute = `*/api/v1/issues/${issueEvidenceEntry.issueId}/evidence`;

describe("the evidence form", () => {
  it.each(["https:example.com/pull/1", "https:/example.com/pull/1"])(
    "shows an inline error and does not send an invalid pull request URL (%s)",
    async (url) => {
      const { services } = renderWithProviders(
        <IssueEvidenceForm issue={issue} onClose={vi.fn<() => void>()} />,
      );

      await act(async () => signInAs(services));
      const user = userEvent.setup();

      await user.type(
        screen.getByRole("textbox", { name: "What does it show?" }),
        "Test link",
      );
      await user.type(
        screen.getByRole("textbox", { name: "Notes" }),
        "A note.",
      );
      await user.selectOptions(
        screen.getByRole("combobox", { name: "Pull request" }),
        "custom",
      );
      const input = screen.getByRole("textbox", { name: "Pull request URL" });

      await user.type(input, url);
      await user.click(screen.getByRole("button", { name: "Add evidence" }));

      expect(input).toHaveAccessibleDescription(
        "Enter an HTTPS pull request URL.",
      );
      expect(services.queryClient.getMutationCache().getAll()).toHaveLength(0);
    },
  );

  it("prevents a native file drop during a save and leaves the file unstaged", async () => {
    const response = Promise.withResolvers<void>();
    const started = Promise.withResolvers<void>();

    onTestFinished(() => {
      response.resolve();
    });
    server.use(
      http.post(listRoute, async () => {
        started.resolve();
        await response.promise;

        return new HttpResponse(null, { status: 422 });
      }),
    );

    const services = createTestServices();

    await signInAs(services);
    renderWithProviders(
      <IssueEvidenceForm issue={issue} onClose={vi.fn<() => void>()} />,
      services,
    );
    const user = userEvent.setup();
    const form = screen.getByRole("form", { name: "Add evidence" });
    const save = screen.getByRole("button", { name: "Add evidence" });

    await user.type(
      screen.getByRole("textbox", { name: "What does it show?" }),
      "Test drop",
    );
    await user.type(screen.getByRole("textbox", { name: "Notes" }), "A note.");
    await user.click(save);
    await started.promise;
    expect(save).toBeDisabled();

    const drop = {
      dataTransfer: {
        files: [new File(["sample"], "during-save.png", { type: "image/png" })],
        types: ["Files"],
      },
    };

    expect(fireEvent.dragOver(form, drop)).toBe(false);
    expect(fireEvent.drop(form, drop)).toBe(false);
    response.resolve();

    await waitFor(() => {
      expect(save).toBeEnabled();
    });
    expect(
      screen.queryByRole("list", { name: "Screenshots to add" }),
    ).not.toBeInTheDocument();
  });

  it("discards a save response and staged files after a different account signs in", async () => {
    const services = createTestServices();
    const { queryClient } = services;

    const added = {
      ...issueEvidenceEntry,
      id: "00000000-0000-4000-8000-000000000398",
      media: [],
    };

    const response = Promise.withResolvers<void>();
    const started = Promise.withResolvers<void>();

    const upload = vi.fn<() => Response>(
      () => new HttpResponse(null, { status: 503 }),
    );

    const close = vi.fn<() => void>();

    onTestFinished(() => {
      response.resolve();
    });
    server.use(
      http.post(listRoute, async () => {
        started.resolve();
        await response.promise;

        return HttpResponse.json(added, { status: 201 });
      }),
      http.post(`${listRoute}/${added.id}/images`, upload),
    );

    await signInAs(services, "admin");
    renderWithProviders(
      <IssueEvidenceForm issue={issue} onClose={close} />,
      services,
    );
    const user = userEvent.setup();

    await user.type(
      screen.getByRole("textbox", { name: "What does it show?" }),
      "Old account draft",
    );
    await user.upload(
      screen.getByLabelText("Add screenshots"),
      new File(["sample"], "old-account.png", { type: "image/png" }),
    );
    await user.click(screen.getByRole("button", { name: "Add evidence" }));
    await started.promise;

    const [save] = queryClient.getMutationCache().getAll();
    const newSessionEntries = { items: [issueEvidenceEntry], more: false };

    await act(async () => {
      await services.auth.signOut();
      await signInAs(services, "contributor");
      queryClient.setQueryData(
        issueKeys.issueEvidence(issueEvidenceEntry.issueId),
        newSessionEntries,
      );
      response.resolve();
    });

    await waitFor(() => {
      expect(save?.state.status).toBe("success");
    });
    expect(
      queryClient.getQueryData(
        issueKeys.issueEvidence(issueEvidenceEntry.issueId),
      ),
    ).toBe(newSessionEntries);
    expect(upload).not.toHaveBeenCalled();
    expect(close).not.toHaveBeenCalled();
  });
});
