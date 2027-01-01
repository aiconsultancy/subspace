import { screen, waitFor, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { axe } from "jest-axe";
import { HttpResponse, http } from "msw";
import { describe, expect, it } from "vitest";

import { renderLive } from "@/test/live-transport.ts";
import { call } from "@/test/mock-requests.ts";
import { server } from "@/test/msw-server.ts";
import { answerDecisionCard, readDecision } from "@/test/reference-cards.ts";

import type { IssueDesign } from "@/integrations/issues/types.ts";

const documents = "*/api/v1/issues/:issue/documents";
const decision = "/decisions/D-00041-PLAT";
const ordinary = "/decisions/D-00042-PLAT";
const issue = "/issues/PLAT-12";
const newer = "PLAT-DOC-7 revision 1";

const gallery = () =>
  within(screen.getByRole("region", { name: "Design screenshots" }));

async function setupDesigns() {
  const { body: original } = await call<IssueDesign>("/documents/PLAT-DOC-4");

  const latest = {
    ...original,
    id: "00000000-0000-4000-8000-000000000a07",
    reference: "PLAT-DOC-7",
    revision: 1,
    updatedAt: "2026-12-03T10:00:00Z",
  };

  const archived = {
    ...latest,
    id: "00000000-0000-4000-8000-000000000a08",
    reference: "PLAT-DOC-8",
    updatedAt: "2026-12-05T10:00:00Z",
    archived: true,
  };

  const foreign = {
    ...archived,
    archived: false,
    issueId: "00000000-0000-4000-8000-000000000a09",
  };

  server.use(
    http.get(documents, ({ request }) => {
      if (new URL(request.url).searchParams.has("cursor"))
        return HttpResponse.json({ items: [latest], nextCursor: null });

      return HttpResponse.json({
        items: [original, archived, foreign],
        nextCursor: "next",
      });
    }),
  );

  return { original, latest };
}

async function pagedProposals(issueId: string) {
  const approval = await readDecision(decision);
  const other = await readDecision(ordinary);
  server.use(
    http.get("*/api/v1/decisions", ({ request }) => {
      const params = new URL(request.url).searchParams;

      if (
        params.get("issue") !== issueId ||
        params.get("status") !== "proposed"
      )
        return undefined;

      return HttpResponse.json(
        params.has("cursor")
          ? { items: [approval], nextCursor: null }
          : { items: [other], nextCursor: "next" },
      );
    }),
    answerDecisionCard(other.id, null),
  );

  return approval;
}

describe("Design context", { timeout: 30_000 }, () => {
  it("links to a newer active design from page two without changing the proposed revision", async () => {
    const { original } = await setupDesigns();
    const reads: string[] = [];
    server.use(
      http.get(
        "*/api/v1/documents/:document/revisions/:number",
        ({ params }) => {
          reads.push(
            `${String(params["document"])}/${String(params["number"])}`,
          );

          return undefined;
        },
      ),
    );
    await renderLive(decision);
    await screen.findByRole("button", { name: /^sessions\.png,/u });
    const warning = gallery().getByRole("alert");
    expect(warning).toHaveTextContent("PLAT-DOC-4 revision 5");
    expect(warning).toHaveTextContent("can unblock frontend work");
    expect(within(warning).getByRole("link", { name: newer })).toHaveAttribute(
      "href",
      "/documents/PLAT-DOC-7?revision=1",
    );

    expect(reads).toStrictEqual([`${original.id}/5`]);
    await expect(axe(warning)).resolves.toHaveNoViolations();
  });

  it.each([403, 404])(
    "drops the newer link if the issue becomes unavailable (%i)",
    async (status) => {
      const { original } = await setupDesigns();
      const { live } = await renderLive(decision);
      await screen.findByRole("link", { name: newer });
      server.use(
        http.get(documents, () =>
          HttpResponse.json(
            {
              type: "urn:subspace:problem:issue-not-found",
              title: "Issue unavailable",
            },
            { status },
          ),
        ),
      );
      live.change("PLAT", original.issueId, "PLAT-12");
      await gallery().findByText("The design for revision 5 is unavailable.");
      expect(gallery().queryByRole("link", { name: newer })).toBeNull();
    },
  );

  it("checks each page of proposals and keeps the warning independent of the issue picker", async () => {
    const user = userEvent.setup();
    const { original } = await setupDesigns();
    const approval = await pagedProposals(original.issueId);
    const { live } = await renderLive(issue);
    const link = await screen.findByRole("link", { name: newer });
    const warning = gallery();
    expect(
      warning.getByRole("link", { name: approval.identifier }),
    ).toHaveAttribute("href", decision);
    await gallery().findByText("Some design approvals could not be checked.");
    await user.selectOptions(
      gallery().getByRole("combobox", { name: "Design document" }),
      original.id,
    );
    await gallery().findByRole("button", { name: /^sessions\.png,/u });
    expect(link).toBeVisible();
    server.use(answerDecisionCard(approval.id, "accepted"));
    live.decisionChanged();
    await waitFor(() =>
      expect(gallery().queryByRole("link", { name: newer })).toBeNull(),
    );
  });

  it.each([403, 503])(
    "keeps the warning when a later check of the approvals fails, until access changes (%i)",
    async (status) => {
      await setupDesigns();
      const { live, services } = await renderLive(issue);
      await screen.findByRole("link", { name: newer });
      server.use(
        http.post("*/api/v1/resolve", () => HttpResponse.json({}, { status })),
      );
      live.decisionChanged();
      await gallery().findByText("Some design approvals could not be checked.");
      expect(gallery().getByRole("link", { name: newer })).toBeVisible();
      live.accessChanged();
      await waitFor(() =>
        expect(gallery().queryByRole("link", { name: newer })).toBeNull(),
      );
      await waitFor(() => expect(services.queryClient.isFetching()).toBe(0));
      await gallery().findByText("Some design approvals could not be checked.");
      expect(gallery().queryByRole("link", { name: newer })).toBeNull();
    },
  );

  it("ignores an earlier response when a decision is settled during the initial approval read", async () => {
    await setupDesigns();
    const approval = await readDecision(decision);
    const pending = Promise.withResolvers<void>();
    const started = Promise.withResolvers<void>();
    server.use(
      answerDecisionCard(approval.id, "proposed", async () => {
        started.resolve();
        await pending.promise;
      }),
    );
    const { live, services } = await renderLive(issue);
    await started.promise;
    await waitFor(() => expect(live.watched()).toContain("PLAT"));
    server.use(answerDecisionCard(approval.id, "withdrawn"));
    live.decisionChanged();
    pending.resolve();
    await waitFor(() => {
      expect(services.queryClient.isFetching()).toBe(0);
      expect(gallery().queryByRole("link", { name: newer })).toBeNull();
    });
  });

  it.each([
    { archived: true, revision: 5 },
    { archived: false, revision: 6 },
  ])(
    "does not suggest an archived or superseded target can unblock work ($revision)",
    async (change) => {
      const { original, latest } = await setupDesigns();
      server.use(
        http.get(documents, () =>
          HttpResponse.json({
            items: [{ ...original, ...change }, latest],
            nextCursor: null,
          }),
        ),
      );
      await renderLive(decision);
      await screen.findByRole("button", { name: /^sessions\.png,/u });
      expect(gallery().getByRole("link", { name: newer })).toBeVisible();
      expect(gallery().queryByText(/can unblock/u)).toBeNull();
    },
  );

  it("shows a primary issue's rounds and drops the selection if the primary link goes away", async () => {
    const user = userEvent.setup();
    const record = await readDecision(ordinary);
    const { body: original } = await call<IssueDesign>("/documents/PLAT-DOC-4");
    server.use(
      http.get(`*/api/v1${ordinary}`, () =>
        HttpResponse.json({ ...record, primaryIssueId: original.issueId }),
      ),
    );
    const { live, services } = await renderLive(ordinary);
    await screen.findByRole("button", { name: /^sessions\.png,/u });
    await user.selectOptions(
      gallery().getByRole("combobox", { name: "Design round" }),
      "4",
    );
    await gallery().findByRole("button", { name: /^sessions-draft\.png,/u });
    // The stream opens again for the page's project, and the page reads the decision once more then.
    await waitFor(() => expect(live.watched()).toContain("PLAT"));
    await waitFor(() => expect(services.queryClient.isFetching()).toBe(0));
    server.use(
      http.get(`*/api/v1${ordinary}`, () =>
        HttpResponse.json({
          ...record,
          primaryIssueId: original.issueId,
          issues: { items: [], count: 0 },
        }),
      ),
    );
    const other = await readDecision(decision);
    live.decisionChanged(other.id);
    await waitFor(() => expect(services.queryClient.isFetching()).toBe(0));
    expect(
      gallery().getByRole("combobox", { name: "Design round" }),
    ).toHaveValue("4");
    live.decisionChanged(record.id);

    await waitFor(() =>
      expect(
        screen.queryByRole("region", { name: "Design screenshots" }),
      ).toBeNull(),
    );
  });
});
