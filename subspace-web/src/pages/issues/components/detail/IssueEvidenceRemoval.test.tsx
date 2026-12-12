import { act, screen, waitFor, within } from "@testing-library/react";
import { HttpResponse, http } from "msw";
import { describe, expect, it, onTestFinished, vi } from "vitest";

import { issueEvidenceEntry } from "@/mocks/fixtures/issues-evidence.ts";
import {
  editNote,
  entryRoute,
  evidenceList,
  expectFailedRefresh,
  failListReads,
  imageName,
  imageRemoval,
  listRoute,
  neighbour,
  openEdit,
  openIssue,
  queryKey,
  remove,
  withoutImage,
} from "@/test/issue-evidence-writes.ts";
import { server } from "@/test/msw-server.ts";

import type { OpenIssue } from "@/test/issue-evidence-writes.ts";
import type { IssueEvidence } from "@/integrations/issues/types.ts";

describe("evidence removal", { timeout: 15_000 }, () => {
  describe.each([
    {
      kind: "entry",
      label: "Remove evidence",
      openerName: "Remove",
      route: `${entryRoute}/remove`,
      response: issueEvidenceEntry,
      remaining: [],
      fallback: "Add evidence",
      announcement: "Evidence removed",
    },
    {
      kind: "screenshot",
      label: "Remove screenshot",
      openerName: `Remove ${imageName}`,
      route: imageRemoval,
      response: withoutImage,
      remaining: [withoutImage],
      fallback: `Remove ${neighbour.fileName}`,
      announcement: "Screenshot removed",
    },
  ])(
    "late $kind removal",
    ({
      label,
      openerName,
      route,
      response,
      remaining,
      fallback,
      announcement,
    }) => {
      async function dismissPendingRemoval() {
        const { article, user } = await openIssue();
        const started = Promise.withResolvers<void>();
        const release = Promise.withResolvers<void>();

        const opener = within(article).getByRole("button", {
          name: openerName,
        });

        const request = vi.fn<() => Promise<Response>>(async () => {
          started.resolve();
          await release.promise;

          return HttpResponse.json(response);
        });

        onTestFinished(() => {
          release.resolve();
        });
        server.use(
          http.post(route, request),
          http.get(listRoute, () => evidenceList(...remaining)),
        );
        await user.click(opener);

        const dialog = screen.getByRole("alertdialog", { name: `${label}?` });

        await user.click(within(dialog).getByRole("button", { name: label }));
        await started.promise;
        await user.keyboard("{Escape}");
        await waitFor(() => {
          expect(dialog).not.toBeInTheDocument();
          expect(opener).toHaveFocus();
        });

        return { user, opener, release: release.resolve, request };
      }

      it("moves focus to the fallback when the opener still has focus", async () => {
        const { opener, release } = await dismissPendingRemoval();

        release();
        await waitFor(() => {
          expect(opener).not.toBeInTheDocument();
          expect(screen.getByRole("button", { name: fallback })).toHaveFocus();
        });
      });

      it("keeps focus on the page after a click outside the opener", async () => {
        const { user, opener, release } = await dismissPendingRemoval();

        await user.click(document.body);
        expect(document.activeElement).toBe(document.body);

        failListReads();
        release();
        await expectFailedRefresh();
        expect(opener).not.toBeInTheDocument();
        expect(document.activeElement).toBe(document.body);
      });

      it("closes a reopened confirmation for the same target", async () => {
        const { user, opener, release, request } =
          await dismissPendingRemoval();

        await user.click(opener);
        const dialog = screen.getByRole("alertdialog", { name: `${label}?` });

        release();
        await waitFor(() => {
          expect(dialog).not.toBeInTheDocument();
          expect(screen.getByRole("button", { name: fallback })).toHaveFocus();
        });
        expect(request).toHaveBeenCalledTimes(1);
      });

      it("announces success politely after dismissal", async () => {
        const { release } = await dismissPendingRemoval();

        const notifications = await screen.findByRole("region", {
          name: /^Notifications/u,
        });

        expect(notifications).toHaveAttribute("aria-live", "polite");

        const messages = within(notifications);
        const earlier = messages.queryAllByText(announcement);

        release();
        await waitFor(() => {
          expect(
            messages
              .getAllByText(announcement)
              .find((item) => !earlier.includes(item)),
          ).toBeVisible();
        });
      });
    },
  );

  it.each([
    {
      label: "Remove screenshot",
      openerName: `Remove ${imageName}`,
      route: imageRemoval,
      dismiss: "Escape",
      keys: "{Escape}",
      response: HttpResponse.json(
        { detail: "You cannot remove this screenshot." },
        { status: 403 },
      ),
      notice: "You cannot remove this screenshot.",
      entryVisible: true,
    },
    {
      label: "Remove evidence",
      openerName: "Remove",
      route: `${entryRoute}/remove`,
      dismiss: "Close",
      keys: "{Shift>}{Tab}{/Shift}{Enter}",
      response: HttpResponse.json(issueEvidenceEntry),
      notice: /the latest could not be read/u,
      entryVisible: false,
    },
  ])(
    "returns focus once when $dismiss closes a pending $label dialog",
    async ({
      label,
      openerName,
      route,
      keys,
      response,
      notice,
      entryVisible,
    }) => {
      const { article, user } = await openIssue();
      const release = Promise.withResolvers<void>();
      const started = Promise.withResolvers<void>();

      const opener = within(article).getByRole("button", {
        name: openerName,
      });

      onTestFinished(() => {
        release.resolve();
      });
      server.use(
        http.post(route, async () => {
          started.resolve();
          await release.promise;

          return response;
        }),
      );
      await user.click(opener);

      const dialog = screen.getByRole("alertdialog", {
        name: `${label}?`,
      });

      const confirm = within(dialog).getByRole("button", { name: label });
      const cancel = within(dialog).getByRole("button", { name: "Cancel" });
      await user.click(confirm);
      await started.promise;
      expect(confirm).toHaveAttribute("aria-disabled", "true");
      expect(cancel).toHaveAccessibleName("Close");
      const restored = vi.fn<() => void>();
      opener.addEventListener("focus", restored);

      await user.keyboard(keys);
      await waitFor(() => {
        expect(dialog).not.toBeInTheDocument();
        expect(opener).toHaveFocus();
      });

      const heading = screen.getByRole("heading", {
        name: /^Evidence/u,
        level: 3,
      });

      heading.focus();

      failListReads();
      release.resolve();
      await screen.findByText(notice);

      expect(article.isConnected).toBe(entryVisible);
      expect(heading).toHaveFocus();
      expect(restored).toHaveBeenCalledTimes(1);
    },
  );

  it("keeps a screenshot removed by a refresh while an edit is in flight", async () => {
    const issue = await openIssue();
    const saving = Promise.withResolvers<void>();
    const response = Promise.withResolvers<void>();
    const saved = { ...issueEvidenceEntry, note: "A new note.", version: 2 };

    onTestFinished(() => {
      response.resolve();
    });
    server.use(
      http.patch(entryRoute, async () => {
        saving.resolve();
        await response.promise;

        return HttpResponse.json(saved);
      }),
      http.get(listRoute, () => evidenceList(withoutImage)),
    );

    await editNote(issue);
    await saving.promise;
    await act(async () => issue.queryClient.invalidateQueries({ queryKey }));
    failListReads();
    response.resolve();

    await expectFailedRefresh();
    expect(issue.queryClient.getQueryData(queryKey)).toStrictEqual({
      items: [{ ...saved, media: withoutImage.media }],
      more: false,
    });
  });

  it.each([
    {
      kind: "entry",
      route: `${entryRoute}/remove`,
      result: [],
      response: { ...issueEvidenceEntry, media: [] },
      label: "Remove evidence?",
      focus: "Add evidence",
    },
    {
      kind: "screenshot",
      route: imageRemoval,
      result: [withoutImage],
      response: withoutImage,
      label: "Remove screenshot?",
      focus: `Remove ${neighbour.fileName}`,
    },
  ] as const)(
    "closes the $kind confirmation and restores focus while evidence refreshes",
    async ({ kind, route, result, response, label, focus }) => {
      const issue = await openIssue();
      const refreshing = Promise.withResolvers<void>();
      const listResponse = Promise.withResolvers<void>();

      onTestFinished(() => {
        listResponse.resolve();
      });
      server.use(
        http.post(route, () => HttpResponse.json(response)),
        http.get(listRoute, async () => {
          refreshing.resolve();
          await listResponse.promise;

          return new HttpResponse(null, { status: 503 });
        }),
      );
      await remove(issue, kind);
      await refreshing.promise;

      await waitFor(() => {
        expect(
          screen.queryByRole("alertdialog", { name: label }),
        ).not.toBeInTheDocument();
        expect(screen.getByRole("button", { name: focus })).toHaveFocus();
      });
      listResponse.resolve();
      await expectFailedRefresh();
      expect(issue.queryClient.getQueryData(queryKey)).toStrictEqual({
        items: result,
        more: false,
      });
    },
  );

  it("removes the selected entry and focuses its next neighbour with an orphaned row above it", async () => {
    const selected = {
      ...issueEvidenceEntry,
      id: "00000000-0000-4000-8000-000000000397",
      title: "Selected check",
      media: [],
    };

    const next = {
      ...issueEvidenceEntry,
      id: "00000000-0000-4000-8000-000000000399",
      title: "Another check",
      media: [],
    };

    let items = [issueEvidenceEntry, selected, next];

    const removal = vi.fn<() => Response>(() => {
      items = [next];

      return HttpResponse.json(selected);
    });

    server.use(
      http.get(listRoute, () => evidenceList(...items)),
      http.post(`${listRoute}/${selected.id}/remove`, removal),
    );

    const issue = await openIssue();
    const nextEntry = screen.getByRole("article", { name: next.title });

    const form = within(await openEdit(issue));
    items = [selected, next];
    await act(async () => issue.queryClient.invalidateQueries({ queryKey }));
    await form.findByRole("button", { name: "Add as new evidence" });
    expect(screen.getByRole("button", { name: "Add evidence" })).toBeDisabled();
    const selectedEntry = screen.getByRole("article", { name: selected.title });
    await remove({ ...issue, article: selectedEntry }, "entry");

    await waitFor(() => {
      expect(
        within(nextEntry).getByRole("heading", { name: next.title }),
      ).toHaveFocus();
    });
    expect(removal).toHaveBeenCalledTimes(1);
    expect(selectedEntry).not.toBeInTheDocument();

    await issue.user.click(form.getByRole("button", { name: "Cancel" }));
    expect(
      form.queryByRole("button", { name: "Add as new evidence" }),
    ).not.toBeInTheDocument();
  });

  it.each([
    { kind: "edit", write: editNote, result: [] },
    {
      kind: "entry",
      write: async (issue: OpenIssue) => remove(issue, "entry"),
      result: [],
    },
    {
      kind: "screenshot",
      write: async (issue: OpenIssue) => remove(issue, "screenshot"),
      result: [withoutImage],
    },
  ])(
    "refreshes stale evidence when a $kind write returns not found",
    async ({ write, result }) => {
      const issue = await openIssue();
      let items: readonly IssueEvidence[] = [issueEvidenceEntry];

      const missing = () => {
        items = result;

        return new HttpResponse(null, { status: 404 });
      };

      server.use(
        http.get(listRoute, () => evidenceList(...items)),
        http.patch(entryRoute, missing),
        http.post(`${entryRoute}/remove`, missing),
        http.post(imageRemoval, missing),
      );
      await write(issue);

      await waitFor(() => {
        expect(issue.queryClient.getQueryData(queryKey)).toStrictEqual({
          items: result,
          more: false,
        });
      });
    },
  );
});
