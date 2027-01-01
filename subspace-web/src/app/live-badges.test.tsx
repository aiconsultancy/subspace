import { act, screen, waitFor, within } from "@testing-library/react";
import { HttpResponse, http } from "msw";
import { afterEach, describe, expect, it, vi } from "vitest";

import { channelKeys } from "@/integrations/channels/keys.ts";
import { badgeRecoveryMs } from "@/integrations/live/hooks.ts";
import { notificationKeys } from "@/integrations/notifications/keys.ts";
import { exampleFleet, trainingFleet } from "@/mocks/fixtures/fleets.ts";
import { initiativeIds, people } from "@/mocks/fixtures/people.ts";
import { countRequests, renderLive } from "@/test/live-transport.ts";
import { server } from "@/test/msw-server.ts";

const reads = (path: string) => countRequests(server.events, "/api/v1/" + path);

describe("live badges", () => {
  afterEach(() => {
    vi.useRealTimers();
  });

  it("uses the pushed totals off page without fetching either badge", async () => {
    const unread = reads("notifications/unread-counts");
    const counts = reads("me/channel-request-counts");

    const { live, services } = await renderLive("/issues/mine", {
      api: "organisation",
      badges: true,
    });

    const rail = within(await screen.findByRole("list", { name: "Work" }));

    await rail.findByRole("link", { name: /^Channels\s*7/u });
    await waitFor(() => expect(services.live.hasBadges()).toBe(true));
    const before = [unread(), counts()];

    const data = {
      total: 32,
      groups: [{ from: "people", type: "mentioned", count: 32 }],
    };

    act(() => {
      live.badge("notificationsChanged", data);
      live.badge("channelStatusChanged", {
        fleetId: exampleFleet.id,
        count: 13,
      });
    });
    await rail.findByRole("link", { name: /^Inbox\s*32/u });
    await rail.findByRole("link", { name: /^Channels\s*17/u });
    expect(
      services.queryClient.getQueryData(notificationKeys.counts({})),
    ).toStrictEqual(data);
    expect([unread(), counts()]).toStrictEqual(before);
  });

  it("counts the menu's requests again when an issue's document is archived, and not for a comment", async () => {
    const issues = reads("issues");
    const counts = reads("me/channel-request-counts");

    const { live, services } = await renderLive("/projects/PLAT/issues", {
      api: "organisation",
      badges: true,
    });

    const rail = within(await screen.findByRole("list", { name: "Work" }));

    await rail.findByRole("link", { name: /^Channels\s*7/u });
    await waitFor(() => {
      expect(live.watched()).toContain("PLAT");
      expect(services.queryClient.isFetching()).toBe(0);
    });
    const before = { issues: issues(), counts: counts() };

    act(() => live.change("PLAT", "issue-1", "PLAT-1", "commentCreated"));
    await waitFor(() => {
      expect(issues()).toBeGreaterThan(before.issues);
      expect(services.queryClient.isFetching()).toBe(0);
    });
    expect(counts()).toBe(before.counts);

    // An approval of the document counts no more. The stream sends no count.
    server.use(
      http.get("*/api/v1/me/channel-request-counts", () =>
        HttpResponse.json({ items: [{ fleetId: exampleFleet.id, count: 2 }] }),
      ),
    );
    act(() => live.change("PLAT", "issue-1", "PLAT-1", "issueUpdated"));
    await expect(
      rail.findByRole("link", { name: /^Channels\s*2/u }),
    ).resolves.toBeVisible();
    expect(counts()).toBe(before.counts + 1);
  });

  it.each(["/", "/channels"])(
    "reads the fleets again on a return to %s after an issue changed",
    async (page) => {
      const statuses = reads(`fleets/${exampleFleet.id}/channel-statuses`);

      const { live, router, services } = await renderLive(page, {
        badges: true,
      });

      const settled = async () =>
        waitFor(() => {
          expect(live.watched()).toContain("PLAT");
          expect(services.queryClient.isFetching()).toBe(0);
          expect(
            services.queryClient.getQueryData(
              channelKeys.statuses(exampleFleet.id),
            ),
          ).toBeDefined();
        });

      await settled();
      await act(async () => router.navigate({ href: "/projects/PLAT/issues" }));
      await screen.findByRole("heading", { name: "Issues" });
      await settled();
      const before = statuses();

      act(() => live.change("PLAT", "issue-1", "PLAT-1", "issueUpdated"));
      await settled();
      expect(statuses()).toBe(before);

      await act(async () => router.navigate({ href: page }));
      await waitFor(() => expect(statuses()).toBeGreaterThan(before));
    },
  );

  it("skips routine polls and refreshes only the fleet that changed", async () => {
    vi.useFakeTimers({ toFake: ["setInterval", "clearInterval"] });
    const first = reads(`fleets/${exampleFleet.id}/channel-statuses`);
    const other = reads(`fleets/${trainingFleet.id}/channel-statuses`);

    const { live, services } = await renderLive("/channels/comms", {
      api: "organisation",
      badges: true,
    });

    await waitFor(() => expect(services.live.hasBadges()).toBe(true));
    await waitFor(() =>
      expect(
        services.queryClient.getQueryData(
          channelKeys.statuses(trainingFleet.id),
        ),
      ).toBeDefined(),
    );
    const before = [first(), other()] as const;

    act(() => {
      vi.advanceTimersByTime(65_000);
    });
    expect([first(), other()]).toStrictEqual(before);
    act(() =>
      live.badge("channelStatusChanged", {
        fleetId: exampleFleet.id,
        count: 0,
      }),
    );
    await waitFor(() => expect(first()).toBe(before[0] + 1));
    expect(other()).toBe(before[1]);
  });

  it.each([
    { page: "/", filter: "every initiative", initiative: "all" },
    { page: "/channels/comms", filter: "every initiative", initiative: "all" },
    // Home shows all fleets, whatever the menu's filter.
    { page: "/", filter: "no fleet", initiative: initiativeIds.research },
  ])(
    "checks the counts alone on $page for $filter every two minutes, and reads the fleet that differs",
    async ({ page, initiative }) => {
      localStorage.setItem(`subspace.initiative.${people.ada.id}`, initiative);
      vi.useFakeTimers({ toFake: ["setInterval", "clearInterval"] });

      const counts = reads("me/channel-request-counts");

      const fleets = [exampleFleet, trainingFleet].map(({ id }) => ({
        statuses: reads(`fleets/${id}/channel-statuses`),
        key: channelKeys.statuses(id),
      }));

      const { services } = await renderLive(page, {
        api: "organisation",
        badges: true,
      });

      const client = services.queryClient;
      const rail = within(await screen.findByRole("list", { name: "Work" }));

      await rail.findByRole("link", { name: /^Channels/u });
      await waitFor(() => {
        expect(services.live.hasBadges()).toBe(true);
        expect(
          fleets.map(({ key }) => client.getQueryState(key)?.status),
        ).toStrictEqual(["success", "success"]);
        expect(client.isFetching()).toBe(0);
      });

      // The stream lost the event of a new request in one fleet.
      client.setQueryData(channelKeys.statuses(exampleFleet.id), []);
      act(() => {
        vi.advanceTimersByTime(badgeRecoveryMs);
      });
      await vi.waitFor(() => {
        expect(counts()).toBe(1);
        expect(fleets.map(({ statuses }) => statuses())).toStrictEqual([2, 1]);
      });
    },
  );

  it("reconciles an open inbox on change and restores polling when the connection stops", async () => {
    vi.useFakeTimers({ toFake: ["setInterval", "clearInterval"] });
    const list = reads("notifications");

    const { live, services } = await renderLive("/inbox", {
      api: "organisation",
      badges: true,
    });

    await waitFor(() => expect(services.live.hasBadges()).toBe(true));
    await waitFor(() => expect(list()).toBeGreaterThan(0));
    const before = list();

    act(() => {
      vi.advanceTimersByTime(65_000);
    });
    expect(list()).toBe(before);
    act(() => live.badge("notificationsChanged", { total: 0, groups: [] }));
    await waitFor(() => expect(list()).toBe(before + 1));
    act(() => services.live.stop());
    act(() => {
      vi.advanceTimersByTime(60_000);
    });
    await waitFor(() => expect(list()).toBe(before + 2));
  });
});
