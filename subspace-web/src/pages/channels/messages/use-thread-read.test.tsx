import { screen } from "@testing-library/react";
import { describe, expect, it } from "vitest";

import { readRecordFor } from "@/integrations/chat/read-record.ts";
import { chatLine } from "@/test/chat-line.ts";
import { renderWithProviders } from "@/test/render.tsx";
import { createTestServices } from "@/test/services.ts";
import { setTab } from "@/test/tab.ts";

import { useThreadRead } from "./use-thread-read.ts";

import type { ChatLine } from "@/lib/irc/model.ts";

const fleet = {
  id: "example-fleet",
  officers: [
    {
      nick: "example-moss",
      name: "Moss",
      rank: "Captain",
      available: true,
    },
  ],
} as const;

const channel = "#example-starbase";

const reply = (id: string, time: number, from = "rui") =>
  chatLine({ id, time, replyTo: "question", from });

function Thread({ replies }: { readonly replies: readonly ChatLine[] }) {
  useThreadRead(fleet, channel, replies);

  return <p>Thread</p>;
}

describe("noting what was seen of a thread", () => {
  it("happens while the thread is open and the tab is shown, but not for officers", async () => {
    setTab("hidden");

    const services = createTestServices();
    const record = readRecordFor(services);

    record.start(fleet.id, channel, 0);
    renderWithProviders(
      <Thread
        replies={[
          reply("first", 1),
          reply("answer", 2, "example-moss"),
          reply("second", 3),
        ]}
      />,
      services,
    );
    await screen.findByText("Thread");
    expect(record.get(fleet.id, channel)?.seen.size).toBe(0);

    setTab("visible");
    expect(record.get(fleet.id, channel)?.seen).toStrictEqual(
      new Map([
        ["first", 1],
        ["second", 3],
      ]),
    );
  });
});
