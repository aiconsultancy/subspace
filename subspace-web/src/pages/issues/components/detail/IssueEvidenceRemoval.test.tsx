import { act, screen, waitFor, within } from "@testing-library/react";
import { HttpResponse, http } from "msw";
import { toast } from "sonner";
import { describe, expect, it, onTestFinished, vi } from "vitest";

import { pageCap } from "@/lib/api/pages.ts";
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

function removalItem(opener: HTMLElement, selector: string) {
  return opener.closest<HTMLElement>(selector) ?? opener;
}

describe("evidence removal", { timeout: 30_000 }, () => {
  describe.each([
    {
      kind: "entry",
      itemSelector: "article",
      label: "Remove evidence",
      openerName: "Remove",
      route: `${entryRoute}/remove`,
      response: issueEvidenceEntry,
      remaining: [],
      missingResponse: () =>
        HttpResponse.json({ items: [], nextCursor: "more" }),
      missingPages: pageCap,
      fallback: "Add evidence",
      announcement: "Evidence removed.",
    },
    {
      kind: "screenshot",
      itemSelector: "li",
      label: "Remove screenshot",
      openerName: `Remove ${imageName}`,
      route: imageRemoval,
      response: withoutImage,
      remaining: [withoutImage],
      missingResponse: () => evidenceList(withoutImage),
      missingPages: 1,
      fallback: `Remove ${neighbour.fileName}`,
      announcement: "Screenshot removed.",
    },
  ])(
    "late $kind removal",
    ({
      label,
      itemSelector,
      openerName,
      route,
      response,
      remaining,
      missingResponse,
      missingPages,
      fallback,
      announcement,
    }) => {
      async function dismissPendingRemoval() {
        const { article, user, queryClient } = await openIssue();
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

        return { user, opener, release: release.resolve, request, queryClient };
      }

      it("restores focus when a live read removes the focused item before the reply", async () => {
        const { opener, queryClient, release } = await dismissPendingRemoval();

        await act(async () => queryClient.invalidateQueries({ queryKey }));
        await waitFor(() => {
          expect(opener).not.toBeInTheDocument();
          expect(screen.getByRole("button", { name: fallback })).toHaveFocus();
        });

        // Somewhere else on the page: Evidence closes with its last entry.
        const elsewhere = screen.getByRole("textbox", {
          name: "Add a comment",
        });

        elsewhere.focus();
        release();
        await screen.findByText(announcement);
        expect(elsewhere).toHaveFocus();
      });

      it("moves focus to the fallback when the opener still has focus", async () => {
        const { opener, release } = await dismissPendingRemoval();

        release();
        await waitFor(() => {
          expect(opener).not.toBeInTheDocument();
          expect(screen.getByRole("button", { name: fallback })).toHaveFocus();
        });
      });

      it("moves focus to the fallback when another control in the removed item has focus", async () => {
        const { opener, release } = await dismissPendingRemoval();
        const item = removalItem(opener, itemSelector);

        const preview = within(item).getByRole("button", {
          name: /^live-update-before\.png/u,
        });

        preview.focus();
        expect(preview).toHaveFocus();

        release();
        await waitFor(() => {
          expect(preview).not.toBeInTheDocument();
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
        expect(screen.getByRole("button", { name: fallback })).toBeVisible();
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

      it("keeps the confirmation closed when the target returns", async () => {
        const { article, user, queryClient } = await openIssue();

        const opener = within(article).getByRole("button", {
          name: openerName,
        });

        await user.click(opener);

        const dialog = screen.getByRole("alertdialog", { name: `${label}?` });

        const readMissing = vi.fn<() => Response>(missingResponse);

        server.use(http.get(listRoute, readMissing));
        await act(async () => queryClient.invalidateQueries({ queryKey }));
        await waitFor(() => {
          expect(dialog).not.toBeInTheDocument();
          expect(screen.getByRole("button", { name: fallback })).toHaveFocus();
        });
        expect(readMissing).toHaveBeenCalledTimes(missingPages);

        const returned = {
          ...issueEvidenceEntry,
          version: issueEvidenceEntry.version + 1,
          mediaRevision: withoutImage.mediaRevision + 1,
        };

        server.use(http.get(listRoute, () => evidenceList(returned)));
        await act(async () => queryClient.invalidateQueries({ queryKey }));

        const restoredArticle = await screen.findByRole("article", {
          name: returned.title,
        });

        await expect(
          within(restoredArticle).findByRole("button", {
            name: openerName,
          }),
        ).resolves.toBeVisible();
        expect(
          screen.queryByRole("alertdialog", { name: `${label}?` }),
        ).not.toBeInTheDocument();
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

      // Somewhere else on the page: Evidence closes with its last entry.
      const elsewhere = screen.getByRole("textbox", { name: "Add a comment" });

      elsewhere.focus();

      failListReads();
      release.resolve();
      await screen.findByText(notice);

      expect(article.isConnected).toBe(entryVisible);
      expect(elsewhere).toHaveFocus();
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
      items: [
        {
          ...saved,
          media: withoutImage.media,
          mediaRevision: withoutImage.mediaRevision,
        },
      ],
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
      // The failed read changes neither the entries nor the focus.
      expect(screen.getByRole("button", { name: focus })).toHaveFocus();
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
    { kind: "entry", route: `${entryRoute}/remove`, label: "Remove evidence" },
    { kind: "screenshot", route: imageRemoval, label: "Remove screenshot" },
  ] as const)(
    "keeps why the $kind was not removed with the question, and after Cancel",
    async ({ kind, route, label }) => {
      const issue = await openIssue();
      const reason = `The ${kind} can't be removed just now.`;

      server.use(
        http.post(route, () =>
          HttpResponse.json({ detail: reason }, { status: 403 }),
        ),
      );
      await remove(issue, kind);

      const question = screen.getByRole("alertdialog", { name: `${label}?` });
      const toasts = screen.getByRole("region", { name: /^Notifications/u });

      await expect(within(question).findByText(reason)).resolves.toBeVisible();
      await expect(within(toasts).findByText(reason)).resolves.toBeVisible();

      const said = vi.spyOn(toast, "error");

      await issue.user.click(
        within(question).getByRole("button", { name: "Cancel" }),
      );
      // For ten seconds more, in the toast that is already there.
      expect(said).toHaveBeenCalledWith(
        reason,
        expect.objectContaining({ duration: 10_000 }),
      );
      expect(within(toasts).getByText(reason)).toBeVisible();
    },
  );

  it("keeps why a dismissed try failed out of the next question", async () => {
    const issue = await openIssue();
    const reason = "Someone else is changing this evidence.";
    const release = Promise.withResolvers<void>();

    onTestFinished(() => {
      release.resolve();
    });
    server.use(
      http.post(`${entryRoute}/remove`, async () => {
        await release.promise;

        return HttpResponse.json({ detail: reason }, { status: 403 });
      }),
    );
    await remove(issue, "entry");
    await issue.user.keyboard("{Escape}");
    await issue.user.click(
      within(issue.article).getByRole("button", { name: "Remove" }),
    );
    release.resolve();

    const toasts = screen.getByRole("region", { name: /^Notifications/u });

    await expect(within(toasts).findByText(reason)).resolves.toBeVisible();
    expect(
      screen.getByRole("alertdialog", { name: "Remove evidence?" }),
    ).not.toHaveTextContent(reason);
  });

  it("says why the last entry was not removed, though its section goes", async () => {
    const issue = await openIssue();

    server.use(
      http.get(listRoute, () => evidenceList()),
      http.post(`${entryRoute}/remove`, () =>
        HttpResponse.json(
          { type: "urn:subspace:problem:evidence-not-found", title: "Gone" },
          { status: 404 },
        ),
      ),
    );
    await remove(issue, "entry");

    const row = await screen.findByRole("group", { name: "Add to this issue" });

    const reason = await screen.findByText(
      /^This evidence entry is no longer/u,
    );

    expect(reason).toBeVisible();

    // The next entry's form does not start with it.
    const add = within(row).getByRole("button", { name: "Add evidence" });

    await waitFor(() => {
      expect(add).toHaveFocus();
    });
    await issue.user.click(add);
    expect(
      screen.getByRole("region", { name: /^Evidence/u }),
    ).not.toHaveTextContent("no longer available");
  });

  it.each([
    {
      kind: "edit",
      problem: "evidence-not-found",
      write: editNote,
      result: [],
    },
    {
      kind: "entry",
      problem: "evidence-not-found",
      write: async (issue: OpenIssue) => remove(issue, "entry"),
      result: [],
    },
    {
      kind: "screenshot",
      problem: "evidence-image-not-found",
      write: async (issue: OpenIssue) => remove(issue, "screenshot"),
      result: [withoutImage],
    },
  ])(
    "refreshes stale evidence when a $kind write returns not found",
    async ({ problem, write, result }) => {
      const issue = await openIssue();
      let items: readonly IssueEvidence[] = [issueEvidenceEntry];

      const missing = () => {
        items = result;

        return HttpResponse.json(
          { type: `urn:subspace:problem:${problem}`, title: "Not Found" },
          { status: 404 },
        );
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
