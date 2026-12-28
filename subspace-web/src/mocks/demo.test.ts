import { describe, expect, it } from "vitest";

import { createTestServices } from "@/test/services.ts";

import { startDemo } from "./demo.ts";

describe("the public demo", () => {
  it("offers no web chat address, because nothing there answers one", async () => {
    const { auth, api } = createTestServices();

    await startDemo(auth);

    const { items } = await api.unwrap(api.client.GET("/api/v1/fleets"));

    expect(items).toHaveLength(2);
    expect(items).toMatchObject([
      { ircWebsocketUrl: null, irc: { websocketUrl: null } },
      { ircWebsocketUrl: null, irc: { websocketUrl: null } },
    ]);
  });
});
