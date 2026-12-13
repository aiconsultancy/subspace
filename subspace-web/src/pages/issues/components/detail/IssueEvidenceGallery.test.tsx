import { act, screen, waitFor, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { describe, expect, it } from "vitest";

import { filePreviewQuery } from "@/components/content/use-file-preview.ts";
import { contentKeys } from "@/integrations/files/keys.ts";
import { fileCacheFor } from "@/integrations/files/queries.ts";
import { issueKeys } from "@/integrations/issues/keys.ts";
import { issueEvidenceEntry } from "@/mocks/fixtures/issues-evidence.ts";
import { send } from "@/test/mock-requests.ts";
import { renderApp } from "@/test/render.tsx";

const key = "PLAT-31";
const [first, second] = issueEvidenceEntry.media;

if (first === undefined || second === undefined)
  throw new Error("Missing screenshot fixtures.");

async function openGallery() {
  const { services } = await renderApp(`/issues/${key}`);

  const article = await screen.findByRole(
    "article",
    { name: issueEvidenceEntry.title },
    { timeout: 10_000 },
  );

  return { services, entry: within(article), user: userEvent.setup() };
}

describe("the evidence gallery", { timeout: 30_000 }, () => {
  it("focuses the previous Remove button after deleting the last tile in the row", async () => {
    const { entry, user } = await openGallery();

    await user.click(
      entry.getByRole("button", { name: `Remove ${second.fileName}` }),
    );
    await user.click(
      within(
        screen.getByRole("alertdialog", { name: "Remove screenshot?" }),
      ).getByRole("button", { name: "Remove screenshot" }),
    );
    await waitFor(() => {
      expect(
        entry.getByRole("button", { name: `Remove ${first.fileName}` }),
      ).toHaveFocus();
    });
  });

  it("drops removed screenshots from the viewer and its caches, then restores focus", async () => {
    const { user, services, entry } = await openGallery();
    const { queryClient } = services;
    const queryKey = issueKeys.issueEvidence(issueEvidenceEntry.issueId);
    const files = fileCacheFor(services);

    async function removeRemotely(id: string) {
      await send(
        "POST",
        `/issues/${key}/evidence/${issueEvidenceEntry.id}/images/${id}/remove`,
        undefined,
      );

      await act(async () => queryClient.invalidateQueries({ queryKey }));
    }

    await user.click(
      entry.getByRole("button", { name: /^live-update-before\.png/u }),
    );

    const dialog = within(
      await screen.findByRole("dialog", { name: first.fileName }),
    );

    await dialog.findByRole("img", { name: first.fileName });

    const previewKey = filePreviewQuery(services, {
      url: first.url,
      name: first.fileName,
      contentType: first.contentType,
    }).queryKey;

    const cachedScreenshot = () => [
      files.get(first.url),
      queryClient.getQueryData(contentKeys.file(first.url)),
      queryClient.getQueryData(previewKey),
    ];

    expect(cachedScreenshot()).toStrictEqual([
      expect.anything(),
      expect.anything(),
      expect.anything(),
    ]);
    dialog.getByRole("button", { name: "Next" }).focus();
    await removeRemotely(first.id);

    const next = within(
      await screen.findByRole("dialog", { name: second.fileName }),
    );

    expect(next.getByRole("button", { name: "Close" })).toHaveFocus();
    expect(cachedScreenshot()).toStrictEqual([undefined, undefined, undefined]);
    await removeRemotely(second.id);

    await waitFor(() => {
      expect(screen.queryByRole("dialog")).not.toBeInTheDocument();
      expect(
        entry.getByRole("heading", { name: issueEvidenceEntry.title }),
      ).toHaveFocus();
    });
  });

  it("restores focus to the panel when the entry of an open viewer is removed", async () => {
    const { user, services, entry } = await openGallery();
    const queryKey = issueKeys.issueEvidence(issueEvidenceEntry.issueId);

    await user.click(
      entry.getByRole("button", { name: /^live-update-before\.png/u }),
    );
    await screen.findByRole("dialog", { name: first.fileName });

    await send(
      "POST",
      `/issues/${key}/evidence/${issueEvidenceEntry.id}/remove`,
      { version: issueEvidenceEntry.version },
    );
    await act(async () => services.queryClient.invalidateQueries({ queryKey }));

    await waitFor(() => {
      expect(screen.queryByRole("dialog")).not.toBeInTheDocument();
      expect(
        screen.getByRole("button", { name: "Add evidence" }),
      ).toHaveFocus();
    });
  });
});
