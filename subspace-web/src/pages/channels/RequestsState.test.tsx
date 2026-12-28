import userEvent from "@testing-library/user-event";
import { http } from "msw";
import { describe, expect, it } from "vitest";

import { exampleFleet } from "@/mocks/fixtures/fleets.ts";
import { problem } from "@/mocks/http.ts";
import { failReads, main, openChannels } from "@/test/channels-page.ts";
import { server } from "@/test/msw-server.ts";

describe("the requests in Comms", () => {
  it("are read again for every fleet that failed, though one of them cannot be read", async () => {
    failReads("channel-statuses");
    server.use(
      http.get(`*/api/v1/fleets/${exampleFleet.id}/channel-statuses`, () =>
        problem(404, "Channel unavailable."),
      ),
    );
    await openChannels("/channels/comms");
    await main().findByRole("heading", {
      name: "This list of requests did not load",
    });

    server.resetHandlers();
    await userEvent.click(main().getByRole("button", { name: "Try again" }));

    await main().findByRole("link", { name: /Rotate agent API tokens/u });
    expect(main().queryByRole("alert")).toBeNull();
  });
});
