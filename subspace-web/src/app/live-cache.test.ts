import { http, HttpResponse } from "msw";
import { describe, expect, it } from "vitest";

import { identityQuery } from "@/integrations/identity/queries.ts";
import { initiativeArchiveKey } from "@/integrations/initiatives/page-keys.ts";
import { server } from "@/test/msw-server.ts";
import { createTestServices, signInAs } from "@/test/services.ts";

describe("live workspace directory", () => {
  it("primes the readable directory without treating every visible initiative as membership", async () => {
    const services = createTestServices();
    await signInAs(services);

    const items = [
      { id: "one", name: "One" },
      { id: "two", name: "Two" },
    ];

    server.use(
      http.get("*/api/v1/me", () =>
        HttpResponse.json({
          isAdmin: true,
          accessStatus: "available",
          directory: { items, memberIds: ["two"] },
        }),
      ),
    );

    const identity = await services.queryClient.query(
      identityQuery(services.api),
    );

    expect(identity.initiatives).toStrictEqual([items[1]]);
    expect(
      services.queryClient.getQueryData(initiativeArchiveKey),
    ).toStrictEqual(items);
  });
});
