import { startSampleClock } from "./clock.ts";
import { installInPageApi } from "./in-page-api.ts";
import { installInPageChat } from "./in-page-chat.ts";
import { mockBuildMarker } from "./markers.ts";
import { signInForMock } from "./sign-in.ts";
import { applyMockParams } from "./state.ts";

import type { AuthSession } from "@/lib/auth/session.ts";

/**
 * Starts the public demo (`pnpm build:demo`): the sample clock and the
 * read-only API and chat in the page, then signs in, so that any address opens
 * on its own page. It takes no mock parameters but `?now=real`.
 */
export async function startDemo(auth: AuthSession) {
  startSampleClock(new URLSearchParams(globalThis.location.search));
  applyMockParams(new URLSearchParams({ latency: "0" }));

  installInPageApi();
  installInPageChat();
  document.documentElement.dataset["mockApi"] = mockBuildMarker;
  await signInForMock(auth);
}
