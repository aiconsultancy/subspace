import { HttpResponse, http } from "msw";
import { describe, expect, it } from "vitest";

import { server } from "@/test/msw-server.ts";

import { createFetchTransport } from "./transport.ts";

describe("createFetchTransport", () => {
  it("asks for what came after the event that it is given", async () => {
    const asked: (string | null)[] = [];

    server.use(
      http.get("*/api/v1/updates", ({ request }) => {
        asked.push(request.headers.get("Last-Event-ID"));

        return new HttpResponse("", {
          headers: { "Content-Type": "text/event-stream" },
        });
      }),
    );

    const transport = createFetchTransport(async () => "token");

    for (const after of ["7", undefined])
      await transport.open({
        projectKeys: [],
        after,
        signal: new AbortController().signal,
        onEvent: () => {},
        onActivity: () => {},
      });

    expect(asked).toStrictEqual(["7", null]);
  });
});
