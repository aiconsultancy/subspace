import { act, screen, waitFor, within } from "@testing-library/react";
import { afterEach, describe, expect, it, vi } from "vitest";

import { channelKeys } from "@/integrations/channels/keys.ts";
import { notificationKeys } from "@/integrations/notifications/keys.ts";
import { exampleFleet, trainingFleet } from "@/mocks/fixtures/fleets.ts";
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

  it("reads the menu's requests again for a pull request, and not for other changes to an issue", async () => {
    const issues = reads("issues");
    const counts = reads("me/channel-request-counts");

    const { live, services } = await renderLive("/projects/PLAT/issues", {
      api: "organisation",
      badges: true,
    });

    const idle = async () =>
      waitFor(() => {
        expect(live.watched()).toContain("PLAT");
        expect(
          services.queryClient.getQueryData(channelKeys.counts),
        ).toBeDefined();
        expect(services.queryClient.isFetching()).toBe(0);
      });

    await idle();
    const before = { issues: issues(), counts: counts() };

    act(() => live.change("PLAT", "issue-1", "PLAT-1"));
    await waitFor(() => expect(issues()).toBeGreaterThan(before.issues));
    await idle();
    expect(counts()).toBe(before.counts);

    act(() => live.change("PLAT", "issue-1", "PLAT-1", "pullRequestUpdated"));
    await waitFor(() => expect(counts()).toBe(before.counts + 1));
  });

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
