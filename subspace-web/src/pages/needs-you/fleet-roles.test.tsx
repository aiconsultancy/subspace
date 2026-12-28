import { act, screen } from "@testing-library/react";
import { HttpResponse, delay, http } from "msw";
import { describe, expect, it } from "vitest";

import { server } from "@/test/msw-server.ts";
import { renderApp } from "@/test/render.tsx";
import { told } from "@/test/told.ts";

describe("fleet requests in Needs you", () => {
  it("leaves them out where the API has no fleet roles, also while the menu asks again", async () => {
    const started = Promise.withResolvers<undefined>();
    const rolesPath = "*/api/v1/me/fleets";

    server.use(
      http.get(rolesPath, () => new HttpResponse(null, { status: 404 })),
    );
    const { services } = await renderApp("/");

    await screen.findByRole("link", { name: /^Decision ·/u });
    await screen.findAllByRole("link", { name: /^Awaiting access/u });
    expect(screen.queryByRole("link", { name: /^Fleet request/u })).toBeNull();
    expect(screen.queryByRole("alert")).toBeNull();

    server.use(
      http.get(rolesPath, async () => {
        started.resolve(undefined);
        await delay("infinite");
      }),
    );
    await act(async () => {
      void services.queryClient.refetchQueries({
        queryKey: ["fleets", "mine"],
      });
      await started.promise;
      await told();
    });
    expect(screen.queryByRole("alert")).toBeNull();
    expect(screen.queryByText("Loading what needs you")).toBeNull();
  });
});
