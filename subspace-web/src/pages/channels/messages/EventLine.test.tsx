import { render, screen } from "@testing-library/react";
import { describe, expect, it } from "vitest";

import { chatLine } from "@/test/chat-line.ts";

import { EventLine } from "./EventLine.tsx";

const joined = (nick: string) =>
  chatLine({ kind: "join", from: nick, text: "joined" });

describe("EventLine", () => {
  it("names the people who did the same together", () => {
    render(
      <EventLine
        officers={[
          {
            nick: "example-rowan",
            name: "Rowan",
            rank: "Rear admiral",
            available: true,
          },
        ]}
        lines={[
          joined("example-rowan"),
          chatLine({
            kind: "part",
            from: "example-moss",
            text: "left (\u0002Bye)",
          }),
          joined("example-juno"),
          joined("example-rowan"),
        ]}
      />,
    );

    expect(
      screen.getByText(
        "Rowan and example-juno joined · example-moss left (Bye)",
      ),
    ).toBeVisible();
  });
});
