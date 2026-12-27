import { describe, expect, it } from "vitest";

import { exampleFleet } from "@/mocks/fixtures/fleets.ts";
import { call } from "@/test/mock-requests.ts";

interface Password {
  readonly account: string;
  readonly password: string;
}

const credentialFor = async (host: string | null) =>
  call<Password>("/me/irc-credential", {
    method: "POST",
    body: { host, port: exampleFleet.irc.port },
  });

describe("mock chat passwords", () => {
  it("issues a new one each time, for the person's account", async () => {
    const first = await credentialFor(exampleFleet.irc.host);
    const second = await credentialFor(exampleFleet.irc.host);

    expect(first).toMatchObject({ status: 200, body: { account: "ada.kim" } });
    expect(second.status).toBe(200);
    expect(second.body.password).not.toBe(first.body.password);
  });

  it("issues none for a server that is no fleet's", async () => {
    await expect(credentialFor("irc.elsewhere.example")).resolves.toMatchObject(
      {
        status: 404,
        body: { detail: "No account sign-in for this server" },
      },
    );
  });
});
