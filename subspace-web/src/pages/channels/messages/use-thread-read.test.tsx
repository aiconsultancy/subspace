import { act, screen } from "@testing-library/react";
import { afterEach, describe, expect, it, vi } from "vitest";

import { readRecordFor } from "@/integrations/chat/read-record.ts";
import { chatLine } from "@/test/chat-line.ts";
import { renderWithProviders } from "@/test/render.tsx";
import { createTestServices } from "@/test/services.ts";

import { useThreadRead } from "./use-thread-read.ts";

import type { ChatLine } from "@/lib/irc/model.ts";

const fleet = "example-fleet";
const channel = "#example-starbase";

const reply = (id: string, time: number) =>
  chatLine({ id, time, replyTo: "question", from: "rui" });

function Thread({ replies }: { readonly replies: readonly ChatLine[] }) {
  useThreadRead(fleet, channel, replies);

  return <p>Thread</p>;
}

describe("noting what was seen of a thread", () => {
  afterEach(() => {
    vi.restoreAllMocks();
  });

  it("happens while the thread is open and the tab is shown", async () => {
    const tab = vi
      .spyOn(document, "visibilityState", "get")
      .mockReturnValue("hidden");

    const services = createTestServices();
    const record = readRecordFor(services);

    record.start(fleet, channel, 0);
    renderWithProviders(
      <Thread replies={[reply("first", 1), reply("second", 2)]} />,
      services,
    );
    await screen.findByText("Thread");
    expect(record.get(fleet, channel)?.seen.size).toBe(0);

    tab.mockReturnValue("visible");
    act(() => {
      document.dispatchEvent(new Event("visibilitychange"));
    });
    expect(record.get(fleet, channel)?.seen).toStrictEqual(
      new Map([
        ["first", 1],
        ["second", 2],
      ]),
    );
  });
});
