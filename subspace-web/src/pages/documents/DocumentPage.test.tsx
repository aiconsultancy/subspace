import { screen, waitFor, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { axe } from "jest-axe";
import { HttpResponse, delay, http } from "msw";
import { describe, expect, it } from "vitest";

import { failNext } from "@/mocks/state.ts";
import { holdRefusal } from "@/test/held-refusal.ts";
import { countRequests, renderLive } from "@/test/live-transport.ts";
import { changeAnswer, server } from "@/test/msw-server.ts";
import { renderApp } from "@/test/render.tsx";

function failWith(status: number) {
  return () => HttpResponse.json({ detail: "Failed." }, { status });
}

describe("an issue document at its latest revision", () => {
  it("shows the revision with its kind, byline and tab title", async () => {
    const { container } = await renderApp("/documents/plat-doc-4");

    await expect(
      screen.findByRole("heading", {
        level: 2,
        name: "Session storage design Design",
      }),
    ).resolves.toBeVisible();
    expect(
      screen.getByRole("heading", { level: 1, name: "PLAT-DOC-4" }),
    ).toBeVisible();
    await expect(
      screen.findByText(
        /^PLAT-DOC-4 · revision 5, the latest · by Lynx \(agent\), 30 Nov 2026 · on/u,
      ),
    ).resolves.toBeVisible();
    await waitFor(() => {
      expect(document.title).toBe("PLAT-DOC-4 · Subspace");
    });
    await expect(axe(container)).resolves.toHaveNoViolations();
  });

  it("shows the reviews, the approval and the trail", async () => {
    await renderApp("/documents/PLAT-DOC-4");

    const reviews = await screen.findByRole("region", {
      name: "Reviews and approval",
    });

    await expect(
      within(reviews).findByText(
        "The required reviews for revision 5 are met.",
      ),
    ).resolves.toBeVisible();
    expect(within(reviews).getByRole("listitem")).toHaveTextContent(
      "Example reviewer, high reasoningMet",
    );
    await expect(
      within(reviews).findByText(/· Waiting for an answer$/u),
    ).resolves.toBeVisible();
    expect(
      within(reviews).getByRole("link", { name: "D-00041-PLAT" }),
    ).toHaveAttribute("href", "/decisions/D-00041-PLAT");
    expect(
      within(screen.getByRole("navigation", { name: "Breadcrumb" }))
        .getAllByRole("listitem")
        .map((item) => item.textContent),
    ).toStrictEqual(["Issues", "PLAT-12", "PLAT-DOC-4"]);
  });

  it("lists every revision, newest first, and the issue it is on", async () => {
    await renderApp("/documents/PLAT-DOC-4");

    const aside = await screen.findByRole("complementary", {
      name: "Revisions",
    });

    await waitFor(() => {
      expect(
        within(aside)
          .getAllByRole("link", { name: /^Revision/u })
          .map((link) => link.textContent),
      ).toStrictEqual([
        "Revision 5",
        "Revision 4",
        "Revision 3",
        "Revision 2",
        "Revision 1",
      ]);
    });
    expect(
      within(aside).getByRole("link", { name: "Revision 5" }),
    ).toHaveAttribute("aria-current", "page");
    expect(
      within(aside).getByRole("link", { name: "Revision 3" }),
    ).toHaveAttribute("href", "/documents/PLAT-DOC-4?revision=3");
    await expect(
      within(aside).findByRole("link", {
        name: /^Todo\s?PLAT-12 Issue short-lived API tokens to agents$/u,
      }),
    ).resolves.toHaveAttribute("href", "/issues/PLAT-12");
  });
});

describe("an older revision", () => {
  it("says it is not the latest and shows its own reviews", async () => {
    const { container } = await renderApp("/documents/PLAT-DOC-4?revision=3");

    await expect(screen.findByRole("note")).resolves.toHaveTextContent(
      "This is revision 3. The latest is revision 5. Read revision 5",
    );
    expect(
      screen.getByRole("link", { name: "Read revision 5" }),
    ).not.toHaveAttribute("aria-current");
    await expect(
      screen.findByText("Revision 3 is missing 1 required review."),
    ).resolves.toBeVisible();
    await expect(
      screen.findByRole("link", { name: "Revision 3" }),
    ).resolves.toHaveAttribute("aria-current", "page");
    await expect(axe(container)).resolves.toHaveNoViolations();
  });

  it("shows no approval line on an older revision", async () => {
    await renderApp("/documents/PLAT-DOC-4?revision=3");

    await expect(
      screen.findByText("Revision 3 is missing 1 required review."),
    ).resolves.toBeVisible();
    expect(screen.queryByText(/Approval decision/u)).toBeNull();
  });

  it("marks each required review met or missing", async () => {
    await renderApp("/documents/PLAT-DOC-4?revision=4");

    const list = await screen.findByRole("list", { name: "Required reviews" });

    expect(
      within(list)
        .getAllByRole("listitem")
        .map((item) => item.textContent),
    ).toStrictEqual([
      "Example reviewer, high reasoningMet",
      "Example planner, any reasoningMissing",
    ]);
    expect(
      screen.getByText("Revision 4 is missing 1 required review."),
    ).toBeVisible();
  });

  it("treats the latest number as the latest revision", async () => {
    await renderApp("/documents/PLAT-DOC-4?revision=5");

    await expect(
      screen.findByText("The required reviews for revision 5 are met."),
    ).resolves.toBeVisible();
    expect(screen.queryByRole("note")).toBeNull();
  });

  it.each(["abc", "0", "-1", "9"])(
    "says revision %s isn’t available",
    async (asked) => {
      await renderApp(`/documents/PLAT-DOC-4?revision=${asked}`);

      const heading = await screen.findByRole("heading", {
        level: 2,
        name: `Revision ${asked} isn’t available`,
      });

      const panel = heading.closest("[role=status]");

      expect(panel).toHaveTextContent(
        "PLAT-DOC-4 has 5 revisions. Read revision 5, the latest.",
      );
      expect(
        screen.getByRole("link", { name: "Read revision 5, the latest" }),
      ).toHaveAttribute("href", "/documents/PLAT-DOC-4");
    },
  );

  it("shows a problem when an older revision fails to load", async () => {
    server.use(
      http.get(
        "*/api/v1/documents/:reference/revisions/:number",
        failWith(500),
      ),
    );
    await renderApp("/documents/PLAT-DOC-4?revision=2");

    await expect(
      screen.findByRole("heading", { name: "This revision did not load" }),
    ).resolves.toBeVisible();
  });
});

describe("other documents and states", () => {
  it("shows an archived, empty document with no reviews required", async () => {
    await changeAnswer("/documents/PLAT-DOC-2", () => ({ content: "" }));
    await renderApp("/documents/PLAT-DOC-2");

    await expect(
      screen.findByText(
        "This document is archived. Its revisions can still be read.",
      ),
    ).resolves.toBeVisible();
    expect(screen.getByText("Revision 1 is empty.")).toBeVisible();
    await expect(
      screen.findByText("No reviews are required for revision 1."),
    ).resolves.toBeVisible();
    expect(
      screen.getByRole("heading", { level: 2, name: "Session API Spec · API" }),
    ).toBeVisible();
  });

  it("says a revision list of one is one revision", async () => {
    await renderApp("/documents/PLAT-DOC-2?revision=2");

    const heading = await screen.findByRole("heading", {
      name: "Revision 2 isn’t available",
    });

    expect(heading.closest("[role=status]")).toHaveTextContent(
      "PLAT-DOC-2 has 1 revision. Read revision 1, the latest.",
    );
  });

  it("tells a viewer what they can do", async () => {
    await renderApp("/documents/PLAT-DOC-4", { persona: "viewer" });

    await expect(
      screen.findByText("You can view Platform API."),
    ).resolves.toBeVisible();
  });

  it("does not show a document outside the viewer's initiatives", async () => {
    await renderApp("/documents/MOB-DOC-1", { persona: "viewer" });

    await expect(
      screen.findByRole("heading", { name: "Document not found" }),
    ).resolves.toBeVisible();
    expect(screen.queryByRole("button", { name: "Try again" })).toBeNull();
  });

  it("reads a 403 as not found", async () => {
    server.use(http.get("*/api/v1/documents/:reference", failWith(403)));
    await renderApp("/documents/PLAT-DOC-4");

    await expect(
      screen.findByRole("heading", { name: "Document not found" }),
    ).resolves.toBeVisible();
  });

  it("stops showing a cached document once access to it is gone", async () => {
    const { services } = await renderApp("/documents/PLAT-DOC-4");

    await screen.findByRole("heading", {
      level: 2,
      name: "Session storage design Design",
    });
    server.use(http.get("*/api/v1/documents/:reference", failWith(403)));
    await services.queryClient.invalidateQueries();

    await expect(
      screen.findByRole("heading", { name: "Document not found" }),
    ).resolves.toBeVisible();
    expect(
      screen.queryByRole("heading", {
        level: 2,
        name: "Session storage design Design",
      }),
    ).toBeNull();
  });

  it("shows nothing cached for a document reopened after access changed", async () => {
    const { router, services } = await renderApp("/documents/PLAT-DOC-4");
    const heading = { level: 2, name: "Session storage design Design" };

    await screen.findByRole("heading", heading);
    await router.navigate({ to: "/issues" });

    // Access changes while the page is closed, and the read is refused.
    services.live.announceAccessChanged();

    const read = holdRefusal("*/api/v1/documents/:reference", 403);

    await router.navigate({ href: "/documents/PLAT-DOC-4" });
    await read.started;

    expect(screen.queryByRole("heading", heading)).toBeNull();

    read.release();
    await expect(
      screen.findByRole("heading", { name: "Document not found" }),
    ).resolves.toBeVisible();
  });

  it("says when the document did not load, and tries again", async () => {
    const user = userEvent.setup();

    for (const _attempt of [1, 2, 3])
      failNext({
        status: 503,
        path: "/api/v1/documents/PLAT-DOC-4",
        method: "GET",
      });

    await renderApp("/documents/PLAT-DOC-4");

    await expect(
      screen.findByText(
        "Subspace is briefly unavailable. Try again in a moment.",
      ),
    ).resolves.toBeVisible();

    await user.click(screen.getByRole("button", { name: "Try again" }));

    await expect(
      screen.findByRole("heading", {
        level: 2,
        name: /Session storage design/u,
      }),
    ).resolves.toBeVisible();
  });

  it("says when the review status or revision list did not load", async () => {
    server.use(
      http.get("*/api/v1/documents/:reference/review-status", failWith(500)),
      http.get("*/api/v1/documents/:reference/revisions", failWith(500)),
    );
    await renderApp("/documents/PLAT-DOC-4");

    await expect(
      screen.findByText("The review status for revision 5 did not load."),
    ).resolves.toBeVisible();
    await expect(
      screen.findByText("The revision list did not load."),
    ).resolves.toBeVisible();
  });

  it("shows a skeleton while the document loads", async () => {
    server.use(
      http.get("*/api/v1/documents/:reference", async () => {
        await delay("infinite");

        return HttpResponse.json({});
      }),
    );
    await renderApp("/documents/PLAT-DOC-4");

    await expect(
      screen.findByText("Loading the document"),
    ).resolves.toBeInTheDocument();
  });
});

describe("revision approval history", () => {
  it("shows the older revision's approval and never applies it to new content", async () => {
    const user = userEvent.setup();
    await renderApp("/documents/PLAT-DOC-4?revision=3");

    const old = within(
      await screen.findByRole("region", {
        name: "Human approval history · revision 3",
      }),
    );

    await expect(
      old.findByRole("link", { name: "D-00032-PLAT" }),
    ).resolves.toBeVisible();
    expect(old.getByText("Approval recorded")).toBeVisible();
    expect(old.getByText(/Approved the session retention/u)).toBeVisible();

    await user.click(screen.getByRole("link", { name: "Read revision 5" }));

    const latest = within(
      await screen.findByRole("region", {
        name: "Human approval history · revision 5",
      }),
    );

    await expect(
      latest.findByText("No answer recorded."),
    ).resolves.toBeVisible();
    expect(screen.queryByRole("link", { name: "D-00032-PLAT" })).toBeNull();
  });

  it("hides cached approval evidence when the evidence read is refused", async () => {
    const { live } = await renderLive("/documents/PLAT-DOC-4?revision=3");
    await screen.findByText("Approval recorded");
    await waitFor(() => {
      expect(live.watched()).toContain("PLAT");
    });

    const snapshots = countRequests(
      server.events,
      "/api/v1/documents/PLAT-DOC-4/revisions/3",
    );

    server.use(
      http.get(
        "*/api/v1/documents/PLAT-DOC-4/revisions/3/human-approval-evidence",
        failWith(403),
      ),
    );
    live.decisionChanged();

    await expect(
      screen.findByText("Approval history is unavailable for this revision."),
    ).resolves.toBeVisible();
    expect(screen.queryByText("Approval recorded")).toBeNull();
    expect(snapshots()).toBe(0);
  });
});
