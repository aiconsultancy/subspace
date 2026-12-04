import { setupWorker } from "msw/browser";

import { handlers } from "./handlers.ts";
import { fixtureEmailDomain, mockBuildMarker } from "./markers.ts";
import { applyMockParams } from "./state.ts";

import type { AuthSession } from "@/lib/auth/session.ts";

/**
 * Starts the in-browser mock API (`pnpm dev:mock`). Reads the mock URL
 * parameters and returns the persona when `?as=` asked to sign in directly.
 */
export async function startMockApi() {
  const signInAs = applyMockParams(
    new URLSearchParams(globalThis.location.search),
  );

  const worker = setupWorker(...handlers);

  await worker.start({ onUnhandledRequest: "bypass", quiet: true });
  document.documentElement.dataset["mockApi"] = mockBuildMarker;
  console.info(`Mock API running; fixture people use @${fixtureEmailDomain}.`);

  return signInAs;
}

/**
 * `?as=<persona>` signs in at once, skipping the sign-in page, and stays on
 * the requested address.
 */
export async function signInForMock(auth: AuthSession) {
  await auth.initialise();

  if (auth.isSignedIn()) return;

  const here = `${globalThis.location.pathname}${globalThis.location.search}`;

  await auth.signIn("dev", here);
}
