import { act, screen, waitFor, within } from "@testing-library/react";
import { HttpResponse, http } from "msw";
import { describe, expect, it, onTestFinished, vi } from "vitest";

import { issueEvidenceEntry } from "@/mocks/fixtures/issues-evidence.ts";
import { server } from "@/test/msw-server.ts";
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
} from "./issue-evidence-write-test.ts";

import type { OpenIssue } from "./issue-evidence-write-test.ts";
import type { IssueEvidence } from "@/integrations/issues/types.ts";

describe("evidence removal", { timeout: 15_000 }, () => {
  it.each([
    {
      kind: "entry",
      label: "Remove evidence",
      openerName: "Remove",
      route: `${entryRoute}/remove`,
      response: issueEvidenceEntry,
      remaining: [],
      fallback: "Add evidence",
    },
    {
      kind: "screenshot",
      label: "Remove screenshot",
      openerName: `Remove ${imageName}`,
      route: imageRemoval,
      response: withoutImage,
      remaining: [withoutImage],
      fallback: `Remove ${neighbour.fileName}`,
    },
  ])(
    "moves focus to the fallback when a dismissed $kind removal succeeds",
    async ({ label, openerName, route, response, remaining, fallback }) => {
      const { article, user } = await openIssue();
      const started = Promise.withResolvers<void>();
      const release = Promise.withResolvers<void>();
      const opener = within(article).getByRole("button", { name: openerName });

      onTestFinished(() => {
        release.resolve();
      });
      server.use(
        http.post(route, async () => {
          started.resolve();
          await release.promise;

          return HttpResponse.json(response);
        }),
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

      release.resolve();
      await waitFor(() => {
        expect(opener).not.toBeInTheDocument();
        expect(screen.getByRole("button", { name: fallback })).toHaveFocus();
        expect(document.body).not.toHaveFocus();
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
      dismiss: "Cancel",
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

      await user.click(confirm);
      await started.promise;
      expect(confirm).toHaveAttribute("aria-disabled", "true");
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
