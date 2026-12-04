/**
 * Mock sign-in: `/config.json` lists development sign-in, pairing or both,
 * as the mock's `auth` mode says (`?auth=`).
 */
import { HttpResponse, http } from "msw";

import { mockRoute } from "@/mocks/http.ts";
import { mockState } from "@/mocks/state.ts";

export const handlers = [
  http.get(
    "*/config.json",
    mockRoute(
      () => {
        const { auth } = mockState();

        return HttpResponse.json({
          version: 1,
          providers: auth === "pairing" ? [] : [{ kind: "dev" }],
          pairing: auth !== "dev",
        });
      },
      {
        anonymous: true,
      },
    ),
  ),

  http.post(
    "*/api/v1/auth/dev/token",
    mockRoute(
      () =>
        HttpResponse.json({
          accessToken: `mock-${mockState().persona}`,
          tokenType: "Bearer",
          expiresIn: 8 * 60 * 60,
        }),
      { anonymous: true },
    ),
  ),
];
