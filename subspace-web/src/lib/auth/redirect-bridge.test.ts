import { describe, expect, it } from "vitest";

import { isMsalBridgePage, relayAuthResponse } from "./redirect-bridge.ts";

import type { BridgeWindow } from "./redirect-bridge.ts";

const embedder = {};

function view(
  address: string,
  {
    framed = false,
    opener = null,
  }: { framed?: boolean; opener?: unknown } = {},
): BridgeWindow {
  const url = new URL(address, "https://subspace.example.com");

  const self: {
    location: BridgeWindow["location"];
    parent: unknown;
    opener: unknown;
  } = {
    location: { pathname: url.pathname, search: url.search, hash: url.hash },
    parent: embedder,
    opener,
  };

  if (!framed) self.parent = self;

  return self;
}

describe("MSAL's redirect bridge", () => {
  it("relays an answer that comes back to a hidden frame or a popup", () => {
    expect(
      isMsalBridgePage(
        view("/auth/callback#code=EXAMPLE&state=EXAMPLE", { framed: true }),
      ),
    ).toBe(true);
    expect(
      isMsalBridgePage(
        view("/auth/callback#error=login_required&state=EXAMPLE", {
          framed: true,
        }),
      ),
    ).toBe(true);
    expect(
      isMsalBridgePage(
        view("/auth/callback?code=EXAMPLE&state=EXAMPLE", { opener: embedder }),
      ),
    ).toBe(true);
  });

  it("starts the app for a sign-in redirect at the top level", () => {
    const workos = view("/auth/callback?code=EXAMPLE&state=EXAMPLE");

    expect(isMsalBridgePage(workos)).toBe(false);
    expect(relayAuthResponse(workos)).toBe(false);
  });

  it("starts the app in a frame without an answer, or on another page", () => {
    expect(isMsalBridgePage(view("/auth/callback", { framed: true }))).toBe(
      false,
    );
    expect(
      isMsalBridgePage(view("/auth/callback#state=EXAMPLE", { framed: true })),
    ).toBe(false);
    expect(
      isMsalBridgePage(
        view("/issues?code=EXAMPLE&state=EXAMPLE", { framed: true }),
      ),
    ).toBe(false);
  });
});
