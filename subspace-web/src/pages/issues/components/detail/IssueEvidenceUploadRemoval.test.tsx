import { act, screen, waitFor, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { HttpResponse, http } from "msw";
import { describe, expect, it, onTestFinished } from "vitest";

import { issueUploadsFor } from "@/integrations/issues/uploads.ts";
import { issueEvidenceEntry } from "@/mocks/fixtures/issues-evidence.ts";
import { queryKey } from "@/test/issue-evidence-writes.ts";
import { renderLive } from "@/test/live-transport.ts";
import { server } from "@/test/msw-server.ts";

const key = "PLAT-31";
const [first, second] = issueEvidenceEntry.media;
const { mediaRevision } = issueEvidenceEntry;

if (first === undefined || second === undefined)
  throw new Error("Missing screenshot fixtures.");

function attachMedia(media: typeof issueEvidenceEntry.media, revision: number) {
  return { ...issueEvidenceEntry, media, mediaRevision: revision };
}

describe("evidence upload and removal", { timeout: 15_000 }, () => {
  it("keeps a locally removed tile gone when its upload response arrives late and refresh fails", async () => {
    const listRoute = `*/api/v1/issues/${issueEvidenceEntry.issueId}/evidence`;
    const imageRoute = `${listRoute}/${issueEvidenceEntry.id}/images`;
    const started = Promise.withResolvers<void>();
    const response = Promise.withResolvers<void>();
    let remote = attachMedia([second], mediaRevision);
    let failedReads = 0;

    onTestFinished(() => {
      response.resolve();
    });
    server.use(
      http.get(listRoute, () =>
        HttpResponse.json({ items: [remote], nextCursor: null }),
      ),
      http.post(imageRoute, async () => {
        started.resolve();
        await response.promise;

        return HttpResponse.json(
          {
            ...first,
            mediaRevision: mediaRevision + 1,
            media: issueEvidenceEntry.media,
          },
          { status: 201 },
        );
      }),
    );
    const { services, live } = await renderLive(`/issues/${key}`);

    const entry = within(
      await screen.findByRole(
        "article",
        { name: issueEvidenceEntry.title },
        { timeout: 4000 },
      ),
    );

    const user = userEvent.setup();
    const uploads = issueUploadsFor(services);

    const target = {
      key: issueEvidenceEntry.issueId,
      kind: "evidence",
      evidenceId: issueEvidenceEntry.id,
    } as const;

    act(() => {
      uploads.send(target, [
        {
          file: new File(["sample"], first.fileName, { type: "image/png" }),
          type: "image/png",
        },
      ]);
    });
    await started.promise;
    await waitFor(() => {
      expect(live.watched()).toContain("PLAT");
    });
    remote = attachMedia(issueEvidenceEntry.media, mediaRevision + 1);
    live.change("PLAT", issueEvidenceEntry.issueId, key);

    const remove = await entry.findByRole("button", {
      name: `Remove ${first.fileName}`,
    });

    server.use(
      http.post(`${imageRoute}/${first.id}/remove`, () =>
        HttpResponse.json(attachMedia([second], mediaRevision + 2)),
      ),
      http.get(listRoute, () => {
        failedReads += 1;

        return new HttpResponse(null, { status: 503 });
      }),
    );
    await user.click(remove);
    await user.click(
      within(
        screen.getByRole("alertdialog", { name: "Remove screenshot?" }),
      ).getByRole("button", { name: "Remove screenshot" }),
    );
    await screen.findByText(/the latest could not be read/u);
    expect(remove).not.toBeInTheDocument();

    const readsBeforeReply = failedReads;
    response.resolve();
    await waitFor(() => {
      expect(uploads.entries(target)).toHaveLength(0);
      expect(failedReads).toBeGreaterThan(readsBeforeReply);
      expect(services.queryClient.getQueryState(queryKey)).toMatchObject({
        status: "error",
        fetchStatus: "idle",
      });
    });
    expect(
      entry.queryByRole("button", { name: /^live-update-before\.png/u }),
    ).not.toBeInTheDocument();
  });
});
