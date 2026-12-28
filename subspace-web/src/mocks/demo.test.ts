import { describe, expect, it } from "vitest";

import { createTestServices } from "@/test/services.ts";

import { startDemo } from "./demo.ts";
import { chatReader } from "./fixtures/chat.ts";

describe("the public demo", () => {
  it("offers a web chat address for each fleet, and a password for it", async () => {
    const { auth, api } = createTestServices();

    await startDemo(auth);

    const { items } = await api.unwrap(api.client.GET("/api/v1/fleets"));

    expect(items).toHaveLength(2);

    for (const { ircHost, ircWebsocketUrl } of items) {
      const host = String(ircHost);

      expect(ircWebsocketUrl).toBe(`wss://${host}/irc`);
      await expect(
        api.unwrap(
          api.client.POST("/api/v1/me/irc-credential", {
            body: { host, port: 6697 },
          }),
        ),
      ).resolves.toMatchObject({ account: chatReader });
    }
  });
});
