import { act, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { axe } from "jest-axe";
import { describe, expect, it } from "vitest";

import { channelKeys } from "@/integrations/channels/keys.ts";
import { exampleFleet, ships, trainingFleet } from "@/mocks/fixtures/fleets.ts";
import {
  channelPath,
  failReads,
  findHeadline,
  main,
  openChannels,
  refreshStatuses,
} from "@/test/channels-page.ts";
import {
  expireStatus,
  forgetStatus,
  generateStatus,
  omitCheckTime,
  receiveRequest,
  withdrawStatus,
} from "@/test/harbour-status.ts";
import { countRequests } from "@/test/live-transport.ts";
import { server } from "@/test/msw-server.ts";

const statusesPath = `/api/v1/fleets/${exampleFleet.id}/channel-statuses`;

const starbaseOf = (fleet: string) =>
  within(main().getByRole("region", { name: fleet })).getByRole("link", {
    name: /^starbase/u,
  });

describe("Status", () => {
  it("shows separate publication and unchanged check times", async () => {
    await openChannels(channelPath(ships.beacon));
    await findHeadline("Changing plan works, and waits for three answers.");
    expect(
      within(main().getByText(/^Updated/u)).getByRole("time"),
    ).toHaveAttribute("datetime", "2026-12-03T17:20:00Z");
    expect(
      within(main().getByText(/^Last checked.*Briefing unchanged/u)).getByRole(
        "time",
      ),
    ).toHaveAttribute("datetime", "2026-12-03T17:21:00.000Z");
  });

  it("refreshes requests and the check time without republishing the briefing", async () => {
    const { services } = await openChannels(channelPath(ships.harbour));

    await findHeadline("The comment limit is holding under load");
    await receiveRequest();
    await refreshStatuses(services);
    await expect(
      main().findByText("Keep the new comment limit?"),
    ).resolves.toBeVisible();
    expect(main().getByRole("link", { name: "Revision 24" })).toBeVisible();
    expect(
      main().getByText("The comment limit is holding under load"),
    ).toBeVisible();
    expect(
      within(main().getByText(/^Updated/u)).getByRole("time"),
    ).toHaveAttribute("datetime", "2026-12-02T09:22:00Z");
    expect(
      within(main().getByText(/^Last checked.*Briefing unchanged/u)).getByRole(
        "time",
      ),
    ).toHaveAttribute("datetime", "2026-12-02T09:30:00Z");
  });

  it("keeps the briefing and its issue links when a request arrives", async () => {
    const { services } = await openChannels(channelPath(ships.harbour));

    await findHeadline("The comment limit is holding under load");
    await receiveRequest();
    await refreshStatuses(services);
    await main().findByText("Keep the new comment limit?");

    const body = main().getByText(/^The trial limit/u);
    const next = main().getByText(/^Next: write the guide/u);

    await expect(
      within(body).findByRole("link", { name: /PLAT-14/u }),
    ).resolves.toHaveAttribute("href", "/issues/PLAT-14");
    await expect(
      within(next).findByRole("link", { name: /PLAT-24/u }),
    ).resolves.toHaveAttribute("href", "/issues/PLAT-24");
    expect(body).toHaveTextContent(
      "The trial limit has run for a day without refusing a person. TriagePLAT-14 asks to keep it for good.",
    );
    expect(next).toHaveTextContent("Next: write the guide in TodoPLAT-24.");
  });

  it("identifies a renewed generated briefing without implying officer confirmation", async () => {
    await generateStatus();
    await openChannels(channelPath(ships.harbour));
    await findHeadline("The comment limit is holding under load");
    expect(
      main().getByRole("link", { name: "Revision 24 · Generated" }),
    ).toBeVisible();
    expect(
      main().getByText(/^Last checked.*Briefing unchanged/u),
    ).toBeVisible();
    expect(main().queryByText("Nothing needed from you")).toBeNull();
  });

  it("does not substitute publication time for an unknown check", async () => {
    await omitCheckTime();
    await openChannels(channelPath(ships.harbour));
    await findHeadline("The comment limit is holding under load");
    expect(main().getByText(/^Updated/u)).toBeVisible();
    expect(main().queryByText(/^Last checked/u)).toBeNull();
  });

  it("distinguishes a withdrawn briefing from a first report", async () => {
    await withdrawStatus();
    await openChannels(channelPath(ships.harbour));
    await findHeadline("No briefing available");
    expect(main().queryByText("Waiting for the first briefing")).toBeNull();
    expect(main().getByText("Status unverified")).toBeVisible();
  });

  it("leads with the briefing and lists the requests separately", async () => {
    await openChannels(channelPath(ships.beacon));
    await findHeadline("Changing plan works, and waits for three answers.");

    expect(
      main().getByRole("heading", { name: "Waiting on you · 2" }),
    ).toBeVisible();
    expect(main().queryByText(/Your decision/u)).toBeNull();
    expect(
      main().getByText("Rotate agent API tokens every 30 days"),
    ).toBeVisible();
    expect(
      main()
        .getAllByRole("link", { name: "View decision" })
        .map((link) => link.getAttribute("href")),
    ).toStrictEqual(["/decisions/D-00023-WEB", "/decisions/D-00042-PLAT"]);
    expect(main().getByRole("link", { name: "View Starbase" })).toHaveAttribute(
      "href",
      channelPath("starbase"),
    );
  });

  it("opens a pull request on GitHub from its reference", async () => {
    await openChannels(channelPath("starbase"));

    const link = await main().findByRole("link", { name: "View pull request" });

    expect(link).toHaveAttribute(
      "href",
      "https://github.com/marsh/tracker/pull/43",
    );
    expect(
      main().getByRole("heading", { name: "Waiting on you · 3" }),
    ).toBeVisible();
    expect(main().getAllByRole("link", { name: "View decision" })).toHaveLength(
      2,
    );
  });

  it("shows all requests with the urgent one first and keeps channel questions in context", async () => {
    const { container } = await openChannels(
      `/channels/${trainingFleet.id}/${ships.skiff}`,
    );

    const heading = await findHeadline(
      "Offline comments queue, but the order needs settling.",
    );

    const section = main().getByRole("heading", { name: "Waiting on you · 4" });
    expect(heading).toAppearBefore(section);
    const rows = within(main().getByRole("article")).getAllByRole("listitem");
    expect(rows.map((row) => row.textContent)).toStrictEqual([
      expect.stringContaining(
        "Urgent · Approve a larger offline store for the field trial",
      ),
      expect.stringContaining(
        "Cache the issue list for offline reading D-00012-MOB",
      ),
      expect.stringContaining("Send queued comments oldest first?"),
      expect.stringContaining("Say how long a failed sync should keep trying"),
    ]);
    await expect(axe(container)).resolves.toHaveNoViolations();
  });

  it("offers destinations for records and leaves channel questions in context", async () => {
    await openChannels(`/channels/${trainingFleet.id}/${ships.skiff}`);
    await main().findByText("Send queued comments oldest first?");
    expect(main().queryByRole("button", { name: /View all/u })).toBeNull();
    expect(
      main().getAllByRole("link", { name: /^View (?:issue|decision)$/u }),
    ).toHaveLength(3);
    expect(main().queryByRole("button", { name: /Reply/u })).toBeNull();
  });

  it("keeps all requests visible when changing Starbase", async () => {
    const user = userEvent.setup();
    await openChannels(`/channels/${trainingFleet.id}/starbase`);
    await main().findByRole("heading", { name: "Waiting on you · 4" });
    expect(
      main().getByText("Send queued comments oldest first?"),
    ).toBeVisible();
    await user.click(starbaseOf("Example fleet"));
    await main().findByRole("heading", { name: "Waiting on you · 3" });
    expect(main().queryByText("Send queued comments oldest first?")).toBeNull();
    await user.click(starbaseOf("Training fleet"));
    await expect(
      main().findByText("Send queued comments oldest first?"),
    ).resolves.toBeVisible();
  });

  it("shows a first request before the first briefing", async () => {
    await forgetStatus();
    await receiveRequest();
    const { container } = await openChannels(channelPath(ships.harbour));
    await findHeadline("Waiting for the first briefing");
    expect(
      main().getByRole("heading", { name: "Waiting on you · 1" }),
    ).toBeVisible();
    expect(main().getByText("Keep the new comment limit?")).toBeVisible();
    expect(main().getByRole("link", { name: "View issue" })).toHaveAttribute(
      "href",
      "/issues/PLAT-14",
    );
    expect(main().queryByText("Nothing needed from you")).toBeNull();
    await expect(axe(container)).resolves.toHaveNoViolations();
  });

  it("keeps the request and its briefing visible when the check expires", async () => {
    await receiveRequest();
    await expireStatus();
    await openChannels(channelPath(ships.harbour));
    await findHeadline("The comment limit is holding under load");
    expect(main().getByText("Status unverified")).toBeVisible();
    expect(main().getByText("Keep the new comment limit?")).toBeVisible();
    expect(main().getByRole("link", { name: "View issue" })).toHaveAttribute(
      "href",
      "/issues/PLAT-14",
    );
    expect(main().queryByText("Nothing needed from you")).toBeNull();
  });

  it("counts a request without a briefing and opens its ship from Comms", async () => {
    await forgetStatus();
    await receiveRequest();
    await openChannels("/channels/comms");
    await expect(
      main().findByRole("link", { name: /Keep the new comment limit/u }),
    ).resolves.toHaveAttribute("href", channelPath(ships.harbour));
    expect(
      main().getByRole("link", { name: "Harbour, 1 request" }),
    ).toBeVisible();
    expect(
      main().getByRole("link", { name: "Comms, 8 requests" }),
    ).toBeVisible();
  });

  it("keeps a request actionable while the briefing is unavailable", async () => {
    await withdrawStatus();
    await receiveRequest();
    await openChannels(channelPath(ships.harbour));
    await findHeadline("No briefing available");
    expect(main().getByText("Status unverified")).toBeVisible();
    expect(
      main().getByRole("heading", { name: "Waiting on you · 1" }),
    ).toBeVisible();
    expect(main().getByRole("link", { name: "View issue" })).toHaveAttribute(
      "href",
      "/issues/PLAT-14",
    );
    expect(main().queryByText("Nothing needed from you")).toBeNull();
  });

  it("says nothing is needed only when the status is current", async () => {
    await openChannels(channelPath(ships.harbour));
    await findHeadline("The comment limit is holding under load");
    expect(main().getByText("Nothing needed from you")).toBeVisible();
  });

  it("marks a late status overdue", async () => {
    await openChannels(channelPath(ships.compass));
    await findHeadline("Search is waiting for the new index");
    expect(main().getByText("Status overdue")).toBeVisible();
  });

  it("says when an officer has not written", async () => {
    await forgetStatus();
    await openChannels(channelPath(ships.harbour));
    await findHeadline("Waiting for the first briefing");
    expect(
      main().getByText(
        "No report has arrived from Sable. Check messages for recent activity.",
      ),
    ).toBeVisible();
  });

  it("keeps the last status unverified while refreshes fail, then drops it", async () => {
    const { services } = await openChannels(channelPath(ships.harbour));
    await findHeadline("The comment limit is holding under load");

    failReads("channel-statuses");
    await refreshStatuses(services);
    await main().findByText("Status unverified");
    expect(main().getByRole("status")).toHaveTextContent(
      "the latest could not be read",
    );
    expect(main().queryByText("Nothing needed from you")).toBeNull();
    await findHeadline("The comment limit is holding under load");

    const key = channelKeys.statuses(exampleFleet.id);

    act(() => {
      services.queryClient.setQueryData(key, (data: unknown) => data, {
        updatedAt: Date.now() - 11 * 60_000,
      });
    });
    await refreshStatuses(services);
    await main().findByRole("alert");
    expect(
      main().queryByText("The comment limit is holding under load"),
    ).toBeNull();

    server.resetHandlers();
    const user = userEvent.setup();
    await user.click(main().getByRole("button", { name: "Try again" }));
    await findHeadline("The comment limit is holding under load");
  });

  it("reads each fleet's statuses once for everything on the page", async () => {
    const count = countRequests(server.events, statusesPath);
    await openChannels(channelPath(ships.beacon));
    await findHeadline("Changing plan works, and waits for three answers.");
    expect(count()).toBe(1);
  });
});
