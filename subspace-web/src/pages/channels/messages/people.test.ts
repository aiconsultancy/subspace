import { describe, expect, it } from "vitest";

import { openConversation, reader } from "@/test/chat.ts";

import { readPeople } from "./people.ts";

describe("the people in a channel", () => {
  it("leaves out an officer who left the fleet", async () => {
    const { chat, read } = await openConversation();
    const conversation = read();
    const { fleet } = conversation;

    const officers = fleet.officers.map((officer) => ({
      ...officer,
      available: officer.name === "Rowan",
    }));

    expect(
      readPeople({ ...conversation, fleet: { ...fleet, officers } }).map(
        ({ name }) => name,
      ),
    ).toStrictEqual([reader, "Rowan"]);
    chat.close();
  });
});
