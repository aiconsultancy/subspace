import { screen, waitFor, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { axe } from "jest-axe";
import { HttpResponse, http } from "msw";
import { describe, expect, it, onTestFinished } from "vitest";

import { relationsOf } from "@/mocks/handlers/issues-shapes.ts";
import { failNext } from "@/mocks/state.ts";
import { relateToWholeProject, storedIssue } from "@/test/issues.ts";
import { renderLive } from "@/test/live-transport.ts";
import { server } from "@/test/msw-server.ts";

const route = "*/api/v1/issues/PLAT-31/relations";
const more = { name: "Load more relations" };
const retry = { name: "Retry loading relations" };

async function panel() {
  return screen.findByRole("region", { name: "Relations" }, { timeout: 5000 });
}

function pageRelations(cursors: (string | null)[], failInitially = true) {
  let fail = failInitially;
  server.use(
    http.get(route, ({ request }) => {
      const cursor = new URL(request.url).searchParams.get("cursor");
      cursors.push(cursor);
      const rows = relationsOf(storedIssue("PLAT-31"));

      if (cursor === "20")
        return HttpResponse.json({
          items: rows.slice(19, 21),
          nextCursor: "middle",
        });

      if (cursor === "middle") {
        if (fail) {
          fail = false;

          return new HttpResponse(null, { status: 422 });
        }

        return HttpResponse.json({
          items: rows.slice(20, 22),
          nextCursor: "last",
        });
      }

      return HttpResponse.json({ items: rows.slice(22), nextCursor: null });
    }),
  );

  return () => {
    fail = true;
  };
}

describe("paging issue relations", { timeout: 15_000 }, () => {
  it("keeps loaded rows through a failure, retries the same cursor and refreshes the last page live", async () => {
    const user = userEvent.setup();
    relateToWholeProject("PLAT-31");
    const cursors: (string | null)[] = [];
    pageRelations(cursors);

    const { live } = await renderLive("/issues/PLAT-31");
    const region = await panel();
    const list = within(region);

    await waitFor(() => {
      expect(live.watched()).toContain("PLAT");
    });
    const loadMore = await list.findByRole("button", more);
    cursors.length = 0;
    await user.click(loadMore);
    const retryButton = await list.findByRole("button", retry);

    expect(list.getAllByRole("link")).toHaveLength(21);
    await user.click(retryButton);
    await list.findByRole("link", { name: /PLAT-8/u });
    await user.click(list.getByRole("button", more));
    await list.findByRole("link", { name: /PLAT-9/u });
    expect(cursors).toStrictEqual(["middle", "middle", "last"]);
    expect(list.getAllByRole("link")).toHaveLength(23);
    expect(list.queryByRole("button", more)).not.toBeInTheDocument();
    await expect(axe(region)).resolves.toHaveNoViolations();

    const last = storedIssue("PLAT-9");
    last.title = "Updated after paging";
    live.change("PLAT", last.id, "PLAT-9");
    await list.findByRole("link", { name: /Updated after paging/u });
  });

  it("retries the first continuation when only the detail has loaded", async () => {
    const user = userEvent.setup();
    relateToWholeProject("PLAT-31");
    failNext({ status: 422, path: "/relations", method: "GET" });
    await renderLive("/issues/PLAT-31");
    const list = within(await panel());
    await user.click(await list.findByRole("button", retry));
    await list.findByRole("link", { name: /PLAT-9/u });
    expect(list.getAllByRole("link")).toHaveLength(23);
    expect(list.queryByRole("button", retry)).not.toBeInTheDocument();
  });

  it("keeps all rows and offers a quiet retry after a middle page fails during a live refresh", async () => {
    const user = userEvent.setup();
    relateToWholeProject("PLAT-31");
    const failMiddle = pageRelations([], false);
    const { live } = await renderLive("/issues/PLAT-31");
    const list = within(await panel());
    await waitFor(() => {
      expect(live.watched()).toContain("PLAT");
    });
    await user.click(await list.findByRole("button", more));
    await list.findByRole("link", { name: /PLAT-8/u });
    await user.click(list.getByRole("button", more));
    await list.findByRole("link", { name: /PLAT-9/u });

    failMiddle();
    const last = storedIssue("PLAT-9");
    last.title = "Retried the refresh";
    live.change("PLAT", last.id, "PLAT-9");
    const retryButton = await list.findByRole("button", retry);
    expect(list.getAllByRole("link")).toHaveLength(23);
    expect(list.queryByRole("alert")).not.toBeInTheDocument();
    expect(list.getByRole("status")).toHaveTextContent(
      "Showing what was last read",
    );
    await user.click(retryButton);
    await list.findByRole("link", { name: /Retried the refresh/u });
    expect(list.queryByRole("button", retry)).not.toBeInTheDocument();
  });

  it.each([403, 404] as const)(
    "hides all rows without retry after a %i",
    async (status) => {
      relateToWholeProject("PLAT-31");
      const { live } = await renderLive("/issues/PLAT-31");
      const list = within(await panel());
      await list.findByRole("link", { name: /PLAT-9/u });
      await waitFor(() => {
        expect(live.watched()).toContain("PLAT");
      });
      server.use(http.get(route, () => new HttpResponse(null, { status })));
      live.change("PLAT", storedIssue("PLAT-9").id, "PLAT-9");
      await list.findByText("Relations are unavailable.");
      expect(list.queryByRole("link")).not.toBeInTheDocument();
      expect(list.queryByRole("button", retry)).not.toBeInTheDocument();
    },
  );

  it("cancels the pending page when opening another issue", async () => {
    const user = userEvent.setup();
    relateToWholeProject("PLAT-31");
    const started = Promise.withResolvers<AbortSignal>();
    const release = Promise.withResolvers<void>();
    onTestFinished(() => {
      release.resolve();
    });
    server.use(
      http.get(route, async ({ request }) => {
        started.resolve(request.signal);
        await release.promise;

        return HttpResponse.json({ items: [], nextCursor: null });
      }),
    );
    await renderLive("/issues/PLAT-31");
    const list = within(await panel());
    const signal = await started.promise;
    await user.click(list.getByRole("link", { name: /PLAT-12/u }));
    await screen.findByRole("heading", { name: "PLAT-12", level: 1 });
    await waitFor(() => {
      expect(signal.aborted).toBe(true);
    });
    release.resolve();
    expect(within(await panel()).getAllByRole("link")).toHaveLength(1);
  });
});
