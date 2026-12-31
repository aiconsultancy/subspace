import { act, screen, waitFor, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { axe } from "jest-axe";
import { afterEach, describe, expect, it, vi } from "vitest";

import { fleetChatsFor } from "@/integrations/chat/fleet-chats.ts";
import { replyTag } from "@/lib/irc/read-line.ts";
import { chatServer } from "@/mocks/chat.ts";
import { exampleFleet, ships, trainingFleet } from "@/mocks/fixtures/fleets.ts";
import { channelPath, openChannels } from "@/test/channels-page.ts";

import type { ChatRecord } from "@/mocks/irc-server.ts";

const say = (nick: string, text: string, more: Partial<ChatRecord> = {}) =>
  chatServer(exampleFleet.irc.host ?? "")?.say({
    channel: "#example-beacon",
    nick,
    command: "PRIVMSG",
    text,
    tags: {},
    time: Date.now(),
    ...more,
  }) ?? "";

const list = () => within(screen.getByRole("navigation", { name: "Channels" }));

/** Opens Starbase's status, once the fleets' chats are there. */
async function openStatus() {
  const opened = await openChannels(channelPath("starbase"));

  await waitFor(() => {
    expect(list().getAllByText("Connected")).toHaveLength(2);
  });
  await list().findByRole("link", { name: "Beacon, 2 requests" });

  return opened;
}

describe("what is unread in the list", () => {
  afterEach(() => {
    vi.unstubAllGlobals();
  });

  it("keeps the chat when a directory refresh temporarily fails", async () => {
    const { services } = await openStatus();
    const chats = fleetChatsFor(services);
    const held = chats.get(exampleFleet.id);

    expect(held).not.toBeNull();
    await act(async () => {
      await expect(
        services.queryClient.fetchQuery({
          queryKey: ["fleets", "directory"],
          staleTime: 0,
          retry: false,
          queryFn: async () => {
            throw new Error("Offline");
          },
        }),
      ).rejects.toThrow("Offline");
    });
    say("rui", "@ada Check the release");
    await list().findByRole("link", {
      name: /Beacon, unread, 1 message for you/u,
    });
    expect(chats.get(exampleFleet.id)).toBe(held);
  });

  it("keeps the last fleet for mentions after leaving Channels", async () => {
    const { router, services } = await openStatus();
    const chats = fleetChatsFor(services);
    const held = chats.get(exampleFleet.id);

    expect(held).not.toBeNull();
    expect(chats.get(trainingFleet.id)).not.toBeNull();
    await act(async () => router.navigate({ to: "/issues/mine" }));
    await waitFor(() => expect(chats.get(trainingFleet.id)).toBeNull());
    expect(chats.get(exampleFleet.id)).toBe(held);

    const work = within(screen.getByRole("list", { name: "Work" }));
    const badge = () => work.getByRole("link", { name: /^Channels/u });

    await waitFor(() => expect(badge()).toHaveTextContent("7 requests"));
    say("rui", "@ada Check the release");
    await waitFor(() => expect(badge()).toHaveTextContent("1 message for you"));

    vi.stubGlobal("sessionStorage", {
      getItem: sessionStorage.getItem.bind(sessionStorage),
      setItem() {
        throw new Error("Quota exceeded");
      },
    });
    await act(async () =>
      router.navigate({
        to: "/channels/$fleet/$channel",
        params: { fleet: trainingFleet.id, channel: "starbase" },
      }),
    );
    await waitFor(() => expect(chats.get(trainingFleet.id)).not.toBeNull());
    await act(async () => router.navigate({ to: "/issues/mine" }));
    await waitFor(() => expect(chats.get(exampleFleet.id)).toBeNull());
    expect(chats.get(trainingFleet.id)).not.toBeNull();
  });

  it("marks the channel, and counts an answer to the person in every place", async () => {
    const question = say("ada", "Which card was refused?", {
      time: Date.now() - 60_000,
    });

    const { container } = await openStatus();

    say("rui", "The second load run is back.");
    await list().findByRole("link", { name: "Beacon, unread, 2 requests" });
    expect(
      list().getByRole("link", { name: "Comms, 7 requests" }),
    ).toBeVisible();

    say("joe", "The one that ends in 4242.", {
      tags: { [replyTag]: question },
    });
    await list().findByRole("link", {
      name: "Beacon, unread, 1 message for you, 2 requests",
    });
    expect(
      list().getByRole("link", {
        name: "Comms, 7 requests, 1 message for you",
      }),
    ).toHaveTextContent(/8/u);
    // The menu loads this item by itself.
    await expect(
      within(screen.getByRole("list", { name: "Work" })).findByRole("link", {
        name: /^Channels/u,
      }),
    ).resolves.toHaveTextContent(
      "Channels8 waiting: 7 requests, 1 message for you",
    );
    await expect(axe(container)).resolves.toHaveNoViolations();
  });

  it("shows a topic without the codes and characters that nobody should see", async () => {
    await openChannels(`${channelPath(ships.beacon)}?tab=messages`);
    await waitFor(() => {
      expect(list().getAllByText("Connected")).toHaveLength(2);
    });
    say("rui", "\u000304Fix\u0003 the \u202Elogin", { command: "TOPIC" });

    await expect(screen.findByText("Fix the login")).resolves.toBeVisible();
  });

  it("puts the focus back on the channel just left, on a phone", async () => {
    vi.stubGlobal("matchMedia", (query: string) => ({
      matches: /max-width|^not /u.test(query),
      addEventListener: () => null,
      removeEventListener: () => null,
    }));

    const user = userEvent.setup();
    const { router } = await openChannels(channelPath(ships.beacon));

    await waitFor(() => {
      expect(list().getByRole("link", { name: /^Beacon/u })).toHaveAttribute(
        "aria-current",
        "page",
      );
    });
    await user.click(screen.getByRole("link", { name: "Back to channels" }));
    await waitFor(() => {
      expect(router.state.location.pathname).toBe("/channels");
      expect(list().getByRole("link", { name: /^Beacon/u })).toHaveFocus();
    });
  });
});
