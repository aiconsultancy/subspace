import { act, screen, waitFor, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { axe } from "jest-axe";
import { HttpResponse, http } from "msw";
import { describe, expect, it } from "vitest";

import {
  beaconCheckouts,
  portalCommitted,
} from "@/mocks/fixtures/crew-checkouts.ts";
import { exampleFleet, ships } from "@/mocks/fixtures/fleets.ts";
import { problem } from "@/mocks/http.ts";
import { countRequests, renderLive } from "@/test/live-transport.ts";
import { server } from "@/test/msw-server.ts";

const channel = `/channels/${exampleFleet.id}/${ships.beacon}`;
const root = `/api/v1/fleets/${exampleFleet.id}/ships/beacon`;
const diff = `${root}/crew/lynx/diff`;
const planChanges = /^src\/billing\/plan-changes\.ts/u;

function dialog() {
  return within(screen.getByRole("dialog", { name: /Crew diffs/u }));
}

async function open(user: ReturnType<typeof userEvent.setup>) {
  await user.click(await screen.findByRole("button", { name: "Crew diffs" }));
  await user.click(
    dialog().getByRole("button", { name: "View diff for Lynx, portal" }),
  );
}

function diffPage(
  files: typeof portalCommitted,
  fingerprint: string,
  nextPage?: string,
) {
  return {
    ship: "beacon",
    member: "lynx",
    project: "portal",
    mode: "branch",
    branch: "plan-change-charge",
    head: "6d20f9a",
    base: { ref: "origin/main", commit: "383b416" },
    fingerprint,
    unstable: false,
    total: 4,
    additions: 20,
    deletions: 4,
    files,
    ...(nextPage && { nextPage }),
  };
}

const continuation = () =>
  HttpResponse.json({
    ...diffPage(portalCommitted, "first", "files-tail"),
    total: portalCommitted.length * 2,
  });

function paged(fingerprint: string, total = portalCommitted.length * 2) {
  return http.get(`*${diff}`, ({ request }) =>
    new URL(request.url).searchParams.has("page")
      ? HttpResponse.json({ ...diffPage(portalCommitted, fingerprint), total })
      : continuation(),
  );
}

const checkouts = {
  queryKey: ["fleets", "crew"],
  predicate: ({ queryKey }: { readonly queryKey: readonly unknown[] }) =>
    queryKey.includes("checkouts"),
};

describe("Crew diffs", () => {
  it("omits a fleet observer's Channels entry when its gateway lacks crew diffs", async () => {
    const probe = `/api/v1/fleets/${exampleFleet.id}/ships/anvil/checkouts`;

    server.use(
      http.get(`*${probe}`, () =>
        problem(404, "This fleet does not support crew changes."),
      ),
    );

    const otherShips = countRequests(
      server.events,
      `/api/v1/fleets/${exampleFleet.id}/ships/beacon/checkouts`,
    );

    await renderLive("/channels", { persona: "viewer" });

    await screen.findByRole("heading", { name: "You can’t see this page" });
    const rail = within(screen.getByRole("list", { name: "Work" }));
    expect(rail.queryByRole("link", { name: "Channels" })).toBeNull();
    expect(screen.queryByRole("button", { name: "Beacon" })).toBeNull();
    expect(otherShips()).toBe(0);
  });

  it("goes directly to the sole checkout and clears its changes on an access event", async () => {
    server.use(
      http.get(`*${root}/checkouts`, () =>
        HttpResponse.json({
          items: beaconCheckouts.slice(0, 1),
          partial: false,
        }),
      ),
    );
    const user = userEvent.setup();
    const { services, live } = await renderLive(channel);

    await user.click(await screen.findByRole("button", { name: "View diff" }));
    await dialog().findByText("6 changed files");
    await expect(axe(screen.getByRole("dialog"))).resolves.toHaveNoViolations();
    await waitFor(() => {
      expect(live.watched().length).toBeGreaterThan(0);
    });
    live.accessChanged();
    await waitFor(() => {
      expect(screen.queryByRole("dialog")).toBeNull();
    });
    await waitFor(() => {
      expect(
        services.queryClient.getQueriesData({
          queryKey: ["fleets", "crew"],
          predicate: ({ queryKey }) => queryKey.includes("diff"),
        }),
      ).toHaveLength(0);
    });
  });

  it("pages the list and the selected patch, and loads each comparison on its own", async () => {
    const user = userEvent.setup();
    await renderLive(channel);

    await open(user);
    await dialog().findByText("Binary file · 247 bytes. No text patch.");
    await user.click(dialog().getByRole("button", { name: "Load more files" }));
    await user.click(
      await dialog().findByRole("button", { name: planChanges }),
    );
    expect(dialog().getByText("Showing part of this patch.")).toBeVisible();
    await user.click(dialog().getByRole("button", { name: "Load more patch" }));
    await dialog().findByText("+export const retries = 0;");

    await user.click(dialog().getByRole("button", { name: "Working" }));
    await dialog().findByText("Working tree compared with HEAD (6d20f9a).");
    expect(dialog().queryByRole("button", { name: planChanges })).toBeNull();
    await user.click(dialog().getByRole("button", { name: "Committed" }));
    await dialog().findByText("2 changed files");
    expect(dialog().getByRole("button", { name: planChanges })).toBeVisible();
    await user.click(dialog().getByRole("button", { name: "All checkouts" }));
    await user.click(
      dialog().getByRole("button", { name: "View diff for Lynx, tracker" }),
    );
    await user.click(dialog().getByRole("button", { name: "Working" }));
    await dialog().findByText("No changes in this comparison.");
  });

  it("keeps Working selected as the roster moves to a new HEAD and reports a stale roster", async () => {
    const user = userEvent.setup();
    const { services } = await renderLive(channel);

    await open(user);
    await user.click(dialog().getByRole("button", { name: "Working" }));
    await dialog().findByText("Working tree compared with HEAD (6d20f9a).");

    const reads = countRequests(server.events, diff);
    server.use(
      http.get(`*${root}/checkouts`, () =>
        HttpResponse.json({
          items: beaconCheckouts.map((item) => ({ ...item, head: "73b4160" })),
          partial: false,
        }),
      ),
    );

    await act(async () => {
      await services.queryClient.invalidateQueries(checkouts);
    });
    await waitFor(() => {
      expect(reads()).toBe(1);
    });
    expect(
      dialog().getByRole("button", { name: "Working", pressed: true }),
    ).toBeVisible();

    server.use(
      http.get(`*${root}/checkouts`, () =>
        problem(503, "Crew changes are unavailable."),
      ),
    );
    await act(async () => {
      await services.queryClient.invalidateQueries(checkouts);
    });
    await dialog().findByText(/Showing what was last read/u);
    expect(
      dialog().getByRole("button", { name: "Working", pressed: true }),
    ).toBeVisible();
  });

  it("keeps the selected comparison and patch through partial roster omissions, then removes them when confirmed", async () => {
    const user = userEvent.setup();
    const { services } = await renderLive(channel);

    await open(user);
    await user.click(dialog().getByRole("button", { name: "Committed" }));
    await user.click(
      await dialog().findByRole("button", { name: planChanges }),
    );
    await user.click(dialog().getByRole("button", { name: "Load more patch" }));
    await dialog().findByText("+export const retries = 0;");

    function roster(partial: boolean) {
      server.use(
        http.get(`*${root}/checkouts`, () =>
          HttpResponse.json({ items: beaconCheckouts.slice(1), partial }),
        ),
      );
    }

    roster(true);
    await act(async () => {
      await services.queryClient.invalidateQueries(checkouts);
    });
    await dialog().findByText("Some crew checkouts are unavailable.");
    expect(
      dialog().getByRole("button", { name: "Committed", pressed: true }),
    ).toBeVisible();
    expect(dialog().getByText("+export const retries = 0;")).toBeVisible();

    roster(false);
    await act(async () => {
      await services.queryClient.invalidateQueries(checkouts);
    });
    await dialog().findByRole("button", {
      name: "View diff for Lynx, tracker",
    });
    expect(dialog().queryByRole("group", { name: "Code block" })).toBeNull();
  });

  it("keeps loaded file and patch pages when Refresh fails temporarily", async () => {
    const user = userEvent.setup();
    await renderLive(channel);

    await open(user);
    await user.click(
      await dialog().findByRole("button", { name: "Load more files" }),
    );
    await user.click(
      await dialog().findByRole("button", { name: planChanges }),
    );
    await user.click(dialog().getByRole("button", { name: "Load more patch" }));
    await dialog().findByText("+export const retries = 0;");
    server.use(
      http.get(`*${diff}`, () => problem(503, "Crew changes are unavailable.")),
    );
    await user.click(dialog().getByRole("button", { name: "Refresh" }));
    await dialog().findByText("Refresh failed. Showing the last diff.");
    expect(
      dialog().getByRole("button", { name: planChanges, pressed: true }),
    ).toBeVisible();
    expect(dialog().getByText("+export const retries = 0;")).toBeVisible();
  });

  it("never fetches a patch by a display path shared by rows on different pages", async () => {
    const patchReads = countRequests(server.events, `${diff}/file`);
    server.use(paged("first"));
    const user = userEvent.setup();
    await renderLive(channel);

    await open(user);
    await user.click(
      await dialog().findByRole("button", { name: planChanges }),
    );
    expect(
      dialog().getByText(/Load the remaining files to continue it/u),
    ).toBeVisible();
    expect(
      dialog().queryByRole("button", { name: "Load more patch" }),
    ).toBeNull();
    await user.click(dialog().getByRole("button", { name: "Load more files" }));
    await waitFor(() => {
      expect(
        dialog().getAllByRole("button", { name: planChanges }),
      ).toHaveLength(2);
    });
    expect(
      dialog().getByText("This patch preview is incomplete."),
    ).toBeVisible();
    expect(
      dialog().queryByRole("button", { name: "Load more patch" }),
    ).toBeNull();
    expect(patchReads()).toBe(0);
  });

  it.each(["📄".repeat(4097), "src/escaped\\path.ts"])(
    "keeps the inline patch for a non-addressable display path",
    async (path) => {
      const patchReads = countRequests(server.events, `${diff}/file`);

      const file = {
        path,
        previousPath: null,
        status: "modified" as const,
        additions: 1,
        deletions: 1,
        patch: "@@ -1 +1 @@\n-before\n+after\n",
        patchNextPage: "tail",
      };

      server.use(
        http.get(`*${diff}`, () =>
          HttpResponse.json({ ...diffPage([file], "first"), total: 1 }),
        ),
      );
      const user = userEvent.setup();
      await renderLive(channel);

      await open(user);
      await dialog().findByText("This patch preview is incomplete.");
      expect(
        dialog().getByRole("group", { name: "Code block" }),
      ).toHaveTextContent("+after");
      expect(
        dialog().queryByRole("button", { name: "Load more patch" }),
      ).toBeNull();
      expect(patchReads()).toBe(0);
    },
  );

  it.each([
    ["second", portalCommitted.length * 2],
    ["first", portalCommitted.length * 2 + 1],
  ] as const)(
    "discards a mixed file page (%s, %i) and waits for Refresh",
    async (fingerprint, total) => {
      server.use(paged(fingerprint, total));
      const user = userEvent.setup();
      await renderLive(channel);

      await open(user);
      await user.click(
        await dialog().findByRole("button", { name: "Load more files" }),
      );
      await dialog().findByText(
        "This checkout changed. Refresh to read the current diff.",
      );
      expect(dialog().queryByRole("group", { name: "Code block" })).toBeNull();
      await user.click(dialog().getByRole("button", { name: "Refresh" }));
      await dialog().findByRole("button", { name: "Load more files" });
    },
  );

  it.each([
    [409, "Load more patch", `${diff}/file`],
    [403, "Load more patch", `${diff}/file`],
    [403, "Refresh", diff],
  ] as const)(
    "keeps the diff hidden after a %s from %s until a successful read",
    async (status, action, path) => {
      const user = userEvent.setup();
      await renderLive(channel);

      await open(user);
      await user.click(
        await dialog().findByRole("button", { name: "Committed" }),
      );
      await user.click(
        await dialog().findByRole("button", { name: planChanges }),
      );

      server.use(
        http.get(`*${path}`, () =>
          problem(status, "The changes are no longer available."),
        ),
      );
      await user.click(dialog().getByRole("button", { name: action }));
      await dialog().findByRole("alert");
      expect(
        dialog().queryByRole("list", { name: "Changed files" }),
      ).toBeNull();
      expect(dialog().queryByRole("group", { name: "Code block" })).toBeNull();

      server.use(
        http.get(`*${diff}`, () =>
          problem(503, "Crew changes are unavailable."),
        ),
      );
      await user.click(dialog().getByRole("button", { name: "Refresh" }));
      await dialog().findByRole("heading", {
        name: "This crew diff did not load",
      });
      expect(dialog().queryByRole("group", { name: "Code block" })).toBeNull();

      server.resetHandlers();
      await user.click(dialog().getByRole("button", { name: "Refresh" }));
      await expect(
        dialog().findByRole("list", { name: "Changed files" }),
      ).resolves.toBeVisible();
    },
  );
});
