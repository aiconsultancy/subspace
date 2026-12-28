import { setupWorker } from "msw/browser";

import { chatSockets } from "./chat.ts";
import { startSampleClock } from "./clock.ts";
import { handlers } from "./handlers.ts";
import { fixtureEmailDomain, mockBuildMarker } from "./markers.ts";
import { signInForMock } from "./sign-in.ts";
import { applyMockParams } from "./state.ts";

import type { AuthSession } from "@/lib/auth/session.ts";

/**
 * Starts the in-browser mock API (`pnpm dev:mock`): the sample clock, then
 * the handlers behind MSW's service worker. Reads the mock URL parameters,
 * and signs in directly when `?as=` asks to.
 */
export async function startMockApi(auth: AuthSession) {
  const search = new URLSearchParams(globalThis.location.search);

  startSampleClock(search);

  const persona = applyMockParams(search);
  const worker = setupWorker(...handlers, chatSockets);

  await worker.start({ onUnhandledRequest: "bypass", quiet: true });
  document.documentElement.dataset["mockApi"] = mockBuildMarker;
  console.info(`Mock API running; fixture people use @${fixtureEmailDomain}.`);

  if (persona) await signInForMock(auth);
}
