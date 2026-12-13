import { act, screen, waitFor, within } from "@testing-library/react";
import { HttpResponse, http } from "msw";
import { describe, expect, it, vi } from "vitest";

import { issueEvidenceEntry } from "@/mocks/fixtures/issues-evidence.ts";
import {
  entryRoute,
  evidenceList,
  failListReads,
  image,
  listRoute,
  openEdit,
  openIssue,
  screenshot,
} from "@/test/issue-evidence-writes.ts";
import { server } from "@/test/msw-server.ts";

import type { IssueEvidence } from "@/integrations/issues/types.ts";
import type { OpenIssue } from "@/test/issue-evidence-writes.ts";

interface Attempt {
  readonly title: string;
  readonly note: string | null;
  readonly idempotencyKey: string;
}

const notFound = () =>
  HttpResponse.json(
    {
      type: "urn:subspace:problem:evidence-not-found",
      detail: "Evidence not found.",
    },
    { status: 404 },
  );

const removed = () =>
  HttpResponse.json(
    {
      type: "urn:subspace:problem:evidence-removed",
      detail: "The evidence this request added has since been removed.",
    },
    { status: 410 },
  );

const created = (title: string) =>
  HttpResponse.json(
    { ...issueEvidenceEntry, id: crypto.randomUUID(), title, media: [] },
    { status: 201 },
  );

/** Records each Add, answers with the next reply and lists what it created. */
function answerAdds(replies: Response[]) {
  const attempts: Attempt[] = [];
  const saved: IssueEvidence[] = [];

  server.use(
    http.get(listRoute, () => evidenceList(issueEvidenceEntry, ...saved)),
    http.post(listRoute, async ({ request }) => {
      // The handler's body is the Add the editor sent.
      // oxlint-disable-next-line typescript/no-unsafe-type-assertion
      attempts.push((await request.json()) as Attempt);

      const reply = replies.shift() ?? created("Unexpected");

      if (reply.status === 201)
        // The reply is the entry this test created.
        // oxlint-disable-next-line typescript/no-unsafe-type-assertion
        saved.push((await reply.clone().json()) as IssueEvidence);

      return reply;
    }),
  );

  return attempts;
}

async function openAdd(issue: Pick<OpenIssue, "user">, title: string) {
  await issue.user.click(screen.getByRole("button", { name: "Add evidence" }));
  const form = screen.getByRole("form", { name: "Add evidence" });
  const fields = within(form);

  await issue.user.type(
    fields.getByRole("textbox", { name: "What does it show?" }),
    title,
  );
  await issue.user.type(
    fields.getByRole("textbox", { name: "Notes" }),
    "Kept notes",
  );
  await issue.user.upload(
    fields.getByLabelText("Add screenshots"),
    screenshot("staged.png"),
  );

  return form;
}

/** What the named form shows of the draft. */
function draftShown(name: "Add evidence" | "Edit evidence") {
  const form = within(screen.getByRole("form", { name }));
  const title = form.getByRole("textbox", { name: "What does it show?" });
  const notes = form.getByRole("textbox", { name: "Notes" });

  return {
    title: Reflect.get(title, "value"),
    notes: Reflect.get(notes, "value"),
    locked: title.matches(":disabled") || notes.matches(":disabled"),
    staged: form.queryByText("staged.png") !== null,
    alerts: form.queryAllByRole("alert").map((alert) => alert.textContent),
  };
}

/** Sends two submit events before React renders again. */
function submitTwice(form: HTMLElement) {
  if (!(form instanceof HTMLFormElement)) throw new Error("Not a form.");

  act(() => {
    form.requestSubmit();
    form.requestSubmit();
  });
}

describe("the evidence editor's write state", { timeout: 30_000 }, () => {
  it("sends one Add for two submits in the same tick", async () => {
    const attempts = answerAdds([created("Once")]);
    const issue = await openIssue();
    const form = await openAdd(issue, "Once");

    submitTwice(form);

    await waitFor(() => {
      expect(
        screen.queryByRole("form", { name: "Add evidence" }),
      ).not.toBeInTheDocument();
    });
    expect(attempts).toHaveLength(1);
  });

  it("offers Add as new evidence from a typed 404 while list reads fail", async () => {
    const issue = await openIssue();
    const form = within(await openEdit(issue));
    const attempts = answerAdds([created(issueEvidenceEntry.title)]);

    failListReads();
    server.use(http.patch(entryRoute, notFound));
    const notes = form.getByRole("textbox", { name: "Notes" });

    await issue.user.clear(notes);
    await issue.user.type(notes, "My draft.");
    await issue.user.upload(
      form.getByLabelText("Add screenshots"),
      screenshot("staged.png"),
    );
    await issue.user.click(form.getByRole("button", { name: "Save" }));

    const recover = await form.findByRole("button", {
      name: "Add as new evidence",
    });

    expect(draftShown("Edit evidence")).toStrictEqual({
      title: issueEvidenceEntry.title,
      notes: "My draft.",
      locked: false,
      staged: true,
      alerts: [
        "This evidence was removed. Add it as new evidence to keep your notes and screenshots.",
      ],
    });

    await issue.user.click(recover);
    await waitFor(() => {
      expect(attempts).toStrictEqual([
        expect.objectContaining({
          title: issueEvidenceEntry.title,
          note: "My draft.",
        }),
      ]);
    });
  });

  it("unlocks the fields with the draft after a removed Add's fresh attempt is rejected", async () => {
    const attempts = answerAdds([
      removed(),
      HttpResponse.json(
        { detail: "Check the evidence and try again." },
        { status: 400 },
      ),
      created("Second try"),
    ]);

    const issue = await openIssue();
    const form = within(await openAdd(issue, "Second try"));

    await issue.user.click(form.getByRole("button", { name: "Add evidence" }));
    await issue.user.click(
      await form.findByRole("button", { name: "Add as new evidence" }),
    );
    await form.findByText("Check the evidence and try again.");

    expect(draftShown("Add evidence")).toStrictEqual({
      title: "Second try",
      notes: "Kept notes",
      locked: false,
      staged: true,
      alerts: [
        "This evidence was removed. Add it as new evidence to keep your notes and screenshots.",
        "Check the evidence and try again.",
      ],
    });

    await issue.user.click(
      form.getByRole("button", { name: "Add as new evidence" }),
    );
    await waitFor(() => {
      expect(attempts).toHaveLength(3);
    });
    expect(
      new Set(attempts.map(({ idempotencyKey }) => idempotencyKey)).size,
    ).toBe(3);
  });

  it("restores an unresolved Add when the editor opens again, and replays its key", async () => {
    const attempts = answerAdds([HttpResponse.error(), created("Kept Add")]);

    const upload = vi.fn<() => Response>(() =>
      HttpResponse.json(
        { ...image, media: [image], mediaRevision: 1 },
        { status: 201 },
      ),
    );

    server.use(http.post(`${listRoute}/:evidenceId/images`, upload));
    const issue = await openIssue();
    const first = within(await openAdd(issue, "Kept Add"));

    await issue.user.click(first.getByRole("button", { name: "Add evidence" }));
    await first.findByRole("button", { name: "Retry" });
    await issue.user.click(first.getByRole("button", { name: "Cancel" }));
    expect(
      screen.queryByRole("form", { name: "Add evidence" }),
    ).not.toBeInTheDocument();

    await issue.user.click(
      screen.getByRole("button", { name: "Add evidence" }),
    );
    const again = within(screen.getByRole("form", { name: "Add evidence" }));

    expect(draftShown("Add evidence")).toStrictEqual({
      title: "Kept Add",
      notes: "Kept notes",
      locked: true,
      staged: true,
      alerts: ["This evidence may already be saved"],
    });

    await issue.user.click(again.getByRole("button", { name: "Retry" }));
    await waitFor(() => {
      expect(upload).toHaveBeenCalledTimes(1);
    });
    expect(attempts).toStrictEqual([attempts[0], attempts[0]]);
  });

  it("keeps an unresolved Add when a removed entry's draft is added as new", async () => {
    const attempts = answerAdds([HttpResponse.error(), created("Kept Add")]);
    const issue = await openIssue();
    const first = within(await openAdd(issue, "Kept Add"));

    await issue.user.click(first.getByRole("button", { name: "Add evidence" }));
    await issue.user.click(
      await first.findByRole("button", { name: "Cancel" }),
    );

    server.use(http.patch(entryRoute, notFound));
    const edit = within(await openEdit(issue));

    await issue.user.type(
      edit.getByRole("textbox", { name: "Notes" }),
      " Other notes.",
    );
    await issue.user.click(edit.getByRole("button", { name: "Save" }));
    await issue.user.click(
      await edit.findByRole("button", { name: "Add as new evidence" }),
    );
    await expect(
      edit.findByText(
        /Another evidence entry for this issue may already be saved/u,
      ),
    ).resolves.toBeVisible();
    await issue.user.click(edit.getByRole("button", { name: "Cancel" }));

    await issue.user.click(
      screen.getByRole("button", { name: "Add evidence" }),
    );
    expect(draftShown("Add evidence")).toMatchObject({
      title: "Kept Add",
      notes: "Kept notes",
      staged: true,
    });
    await issue.user.click(
      within(screen.getByRole("form", { name: "Add evidence" })).getByRole(
        "button",
        { name: "Retry" },
      ),
    );
    await waitFor(() => {
      expect(attempts).toStrictEqual([attempts[0], attempts[0]]);
    });
  });
});
