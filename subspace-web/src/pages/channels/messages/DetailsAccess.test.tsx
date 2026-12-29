import { act, waitFor, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { http, HttpResponse } from "msw";
import { describe, expect, it } from "vitest";

import { chatDraftKey, chatDraftsFor } from "@/integrations/chat/drafts.ts";
import { operatedFleetsQuery } from "@/integrations/fleets/queries.ts";
import { chatServer } from "@/mocks/chat.ts";
import { exampleFleet } from "@/mocks/fixtures/fleets.ts";
import { channelPath, main, openChannels } from "@/test/channels-page.ts";
import { server as api } from "@/test/msw-server.ts";

const channel = `#${exampleFleet.slug}-starbase`;
const messages = `${channelPath("starbase")}?tab=messages`;

const server = () => {
  const chat = chatServer(exampleFleet.irc.host ?? "");

  if (!chat) throw new Error("Missing fixture chat server");

  return chat;
};

const findPanel = async () =>
  main().findByRole("complementary", { name: "Channel details" });

describe("thread access", () => {
  it("lets a member inspect a request before the first reply after losing write access", async () => {
    let canMessage = true;

    api.use(
      http.get("*/api/v1/me/fleets", () =>
        HttpResponse.json({
          items: [
            {
              id: exampleFleet.id,
              name: exampleFleet.name,
              role: "fleetAdmin",
              canMessage,
            },
          ],
        }),
      ),
    );

    const user = userEvent.setup();

    const { services } = await openChannels(messages);
    await main().findByRole("link", { name: "Channel details" });

    const id = server().say({
      channel,
      nick: "example-rowan",
      command: "PRIVMSG",
      text: "@example-perseus, is the build ready?",
      tags: {},
      time: Date.now(),
    });

    server().say({
      channel,
      nick: "example-perseus",
      command: "NOTICE",
      text: "accepted",
      tags: { "+draft/reply": id, "+stargate/progress": "accepted" },
      time: Date.now(),
    });

    const key = chatDraftKey(
      { fleet: exampleFleet, channel: { name: channel } },
      id,
    );

    const drafts = chatDraftsFor(services);

    await act(async () => {
      await drafts.send(key, "Refused reply", async () => ({
        status: "refused",
        reason: "Too long.",
      }));
      await drafts.send(key, "Unconfirmed reply", async () => ({
        status: "unconfirmed",
      }));
    });

    await user.click(
      await main().findByRole("link", { name: /Review unsent replies/u }),
    );
    const recovery = within(await findPanel());
    expect(
      recovery.getAllByRole("button", { name: "Send again" }),
    ).toHaveLength(2);
    await user.click(recovery.getByRole("link", { name: "Close details" }));

    canMessage = false;
    await act(async () => {
      await services.queryClient.refetchQueries(
        operatedFleetsQuery(services.api),
      );
    });

    const request = await main().findByRole("link", { name: /View request/u });
    expect(
      main().queryByRole("link", { name: /Review unsent replies/u }),
    ).toBeNull();
    await user.click(request);

    const panel = within(await findPanel());

    await panel.findByRole("heading", { name: "Status" });
    expect(panel.queryByRole("textbox")).not.toBeInTheDocument();
    await user.click(panel.getByRole("link", { name: "Close details" }));

    request.focus();
    server().say({
      channel,
      nick: "example-perseus",
      command: "PRIVMSG",
      text: "Ready",
      tags: { "+draft/reply": id },
      time: Date.now(),
    });
    await waitFor(() => expect(request).toHaveAccessibleName(/1 reply/u));
    expect(request).toHaveFocus();
  });
});
