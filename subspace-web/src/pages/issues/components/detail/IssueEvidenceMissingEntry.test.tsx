import { act, within } from "@testing-library/react";
import { HttpResponse, http } from "msw";
import { describe, expect, it, vi } from "vitest";

import { pageCap } from "@/lib/api/pages.ts";
import { issueEvidenceEntry } from "@/mocks/fixtures/issues-evidence.ts";
import {
  entryRoute,
  listRoute,
  openEdit,
  openIssue,
  queryKey,
} from "@/test/issue-evidence-writes.ts";
import { server } from "@/test/msw-server.ts";

const notFound = () =>
  HttpResponse.json(
    {
      type: "urn:subspace:problem:evidence-not-found",
      detail: "Evidence not found.",
    },
    { status: 404 },
  );

describe("an edited entry a list read leaves out", { timeout: 30_000 }, () => {
  it("settles an entry a capped list read leaves out with the entry's own read", async () => {
    const issue = await openIssue();
    const form = within(await openEdit(issue));
    const entryRead = vi.fn<() => Response>(notFound);

    server.use(
      http.get(listRoute, ({ request }) => {
        const page = Number(new URL(request.url).searchParams.get("cursor"));

        return HttpResponse.json({
          items: [
            {
              ...issueEvidenceEntry,
              id: `other-${page}`,
              title: `Another check ${page}`,
              media: [],
            },
          ],
          nextCursor: String(page + 1),
        });
      }),
      http.get(entryRoute, entryRead),
    );
    await act(async () => issue.queryClient.invalidateQueries({ queryKey }));

    await expect(
      form.findByRole("button", { name: "Add as new evidence" }),
    ).resolves.toBeEnabled();
    expect(entryRead).toHaveBeenCalledTimes(1);
    expect(pageCap).toBeGreaterThan(1);
  });
});
