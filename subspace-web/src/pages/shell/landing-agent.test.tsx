import { screen } from "@testing-library/react";
import { HttpResponse, http } from "msw";
import { describe, expect, it } from "vitest";

import { setPersona } from "@/mocks/state.ts";
import { get, json } from "@/test/mock-requests.ts";
import { server } from "@/test/msw-server.ts";
import { renderApp } from "@/test/render.tsx";

import type { Me } from "@/integrations/identity/types.ts";

describe("an agent at the root", () => {
  it("still goes to My issues", async () => {
    setPersona("contributor");
    const me = await json<Me>(await get("/me"));

    server.use(
      http.get("*/api/v1/me", () =>
        HttpResponse.json({ ...me, kind: "agent" }),
      ),
    );

    const { router } = await renderApp("/", { persona: "contributor" });

    await expect(
      screen.findByRole("heading", { name: "My issues", level: 1 }),
    ).resolves.toBeVisible();
    expect(router.state.location.pathname).toBe("/issues/mine");
  });
});
