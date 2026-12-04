import { http, HttpResponse } from "msw";
import { describe, expect, it } from "vitest";

import { server } from "@/test/msw-server.ts";

import { createDevAdapter } from "./dev-adapter.ts";

/** Answers development sign-in and keeps each request body it was sent. */
function captureBodies() {
  const bodies: unknown[] = [];

  server.use(
    http.post("*/api/v1/auth/dev/token", async ({ request }) => {
      bodies.push(await request.json());

      return HttpResponse.json({
        accessToken: "dev-token",
        tokenType: "Bearer",
        expiresIn: 60,
      });
    }),
  );

  return bodies;
}

describe("development sign-in", () => {
  it("leaves blank fields out of the request", async () => {
    const bodies = captureBodies();
    const adapter = createDevAdapter();

    await adapter.signIn({ kind: "dev", name: "  ", email: "" });
    await adapter.signIn({ kind: "dev" });

    expect(bodies).toStrictEqual([{}, {}]);
  });

  it("sends the fields that were filled in, trimmed", async () => {
    const bodies = captureBodies();
    const adapter = createDevAdapter();

    await expect(
      adapter.signIn({ kind: "dev", name: " Ada Kim ", email: "" }),
    ).resolves.toStrictEqual({ name: "Ada Kim", username: null });
    await adapter.signIn({ kind: "dev", email: "ada@example.test" });

    expect(bodies).toStrictEqual([
      { name: "Ada Kim" },
      { email: "ada@example.test" },
    ]);
    expect(adapter.getAccessToken()).toBe("dev-token");
  });

  it("forgets this tab's token when another tab signs out", async () => {
    captureBodies();

    const adapter = createDevAdapter();

    await adapter.signIn({ kind: "dev" });
    await adapter.forgetLocally();

    expect(createDevAdapter().initialise()).toBeNull();
  });
});
