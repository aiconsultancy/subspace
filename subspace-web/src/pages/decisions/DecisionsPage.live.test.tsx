import { act, screen, waitFor, within } from "@testing-library/react";
import { HttpResponse, http } from "msw";
import { describe, expect, it } from "vitest";

import { dropRefreshes } from "@/integrations/live/refresh.ts";
import { issueIdOf } from "@/mocks/fixtures/issues.ts";
import { countRequests, renderLive } from "@/test/live-transport.ts";
import { call } from "@/test/mock-requests.ts";
import { server } from "@/test/msw-server.ts";
import { told } from "@/test/told.ts";

import type { Decision, DecisionPage } from "@/integrations/decisions/types.ts";

/** Opens the log, and waits until the stream covers it and it has settled. */
async function openLog() {
  const page = await renderLive("/decisions");

  await screen.findByRole("button", { name: "Proposed 10" });
  await waitFor(() => {
    expect(page.live.watched()).toContain("PLAT");
    expect(page.services.queryClient.isFetching()).toBe(0);
  });
  // The stream that opened has just refreshed it all.
  dropRefreshes(page.services.queryClient);

  return page;
}

/**
 * Puts one more proposal, a copy of the first, in the log and its count. The
 * returned function changes that same proposal on the server.
 */
async function logElsewhere(change: Partial<Decision> = {}) {
  const { body } = await call<DecisionPage>("/decisions?status=proposed");

  let added = body.items.slice(0, 1).map((item) => ({
    ...item,
    id: "logged-elsewhere",
    identifier: "D-90001-PLAT",
    ...change,
  }));

  server.use(
    http.get("*/api/v1/decisions", () =>
      HttpResponse.json({ ...body, items: [...added, ...body.items] }),
    ),
    http.get("*/api/v1/decisions/counts", () =>
      HttpResponse.json({
        proposed: 11,
        accepted: 0,
        rejected: 0,
        superseded: 0,
        withdrawn: 0,
      }),
    ),
  );

  return (next: Partial<Decision>) => {
    added = added.map((item) => ({ ...item, ...next }));
  };
}

const newRow = async () =>
  screen.findByRole("link", { name: /^D-90001-PLAT: /u });

/** The row of the proposal that was logged elsewhere: the first, and the only one of it. */
async function loggedRow() {
  await newRow();
  const list = within(screen.getByRole("list", { name: "Decisions" }));
  const [row] = list.getAllByRole("listitem");

  if (!row) throw new Error("The log is empty.");

  await within(row).findByRole("link", { name: /^D-90001-PLAT: /u });

  return within(row);
}

describe("the decisions log while the stream is open", () => {
  it("adds a decision logged elsewhere to the list and to its tab's count, and reads nothing for a comment", async () => {
    const { live, services } = await openLog();

    await logElsewhere();
    const lists = countRequests(server.events, "/api/v1/decisions");
    const counts = countRequests(server.events, "/api/v1/decisions/counts");

    act(() => {
      live.decisionChanged(
        "logged-elsewhere",
        "D-90001-PLAT",
        "comment.created",
      );
    });
    await act(told);
    await waitFor(() => {
      expect(services.queryClient.isFetching()).toBe(0);
    });
    expect([lists(), counts()]).toStrictEqual([0, 0]);

    act(() => {
      live.decisionChanged(
        "logged-elsewhere",
        "D-90001-PLAT",
        "decision.logged",
      );
    });

    await expect(newRow()).resolves.toBeVisible();
    await expect(
      screen.findByRole("button", { name: "Proposed 11" }),
    ).resolves.toBeVisible();
    expect([lists(), counts()]).toStrictEqual([1, 1]);
  });

  it("has a decision that was logged while another page was open", async () => {
    const { live, router, services } = await openLog();

    await act(async () => router.navigate({ href: "/projects/PLAT" }));
    await screen.findByRole("heading", { level: 2, name: "Platform API" });
    await waitFor(() => {
      expect(live.watched()).toContain("PLAT");
      expect(services.queryClient.isFetching()).toBe(0);
    });
    await logElsewhere();
    act(() => {
      live.decisionChanged("logged-elsewhere");
    });
    await act(async () => router.navigate({ href: "/decisions" }));

    await expect(newRow()).resolves.toBeVisible();
    await expect(
      screen.findByRole("button", { name: "Proposed 11" }),
    ).resolves.toBeVisible();
  });

  it("says that a proposal has no primary issue once that issue moves away", async () => {
    const id = issueIdOf("PLAT-12");

    const change = await logElsewhere({
      hasChoices: false,
      primaryIssueId: id,
      issues: {
        count: 1,
        items: [{ id, identifier: "PLAT-12", title: "Linked" }],
      },
    });

    const { live, services } = await renderLive("/decisions");

    const before = await loggedRow();

    expect(before.queryByText("No primary issue")).toBeNull();
    await waitFor(() => {
      expect(live.watched()).toContain("PLAT");
      expect(services.queryClient.isFetching()).toBe(0);
    });

    change({ primaryIssueId: null, issues: { count: 0, items: [] } });
    act(() => {
      live.change("PLAT", id, "MOB-77", "issueMoved");
    });

    await waitFor(async () => {
      expect((await loggedRow()).getByText("No primary issue")).toBeVisible();
    });
  });
});
