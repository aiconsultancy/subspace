import { appPath } from "@/lib/base-path.ts";

import { mintSampleInvite } from "./pairing-state.ts";

import type { AuthSession } from "@/lib/auth/session.ts";

/**
 * Signs in at once, skipping the sign-in page, and stays on the requested
 * address. With `?auth=pairing` it pairs this browser.
 */
export async function signInForMock(auth: AuthSession) {
  await auth.initialise();

  if (auth.isSignedIn()) return;

  const { pathname, search } = globalThis.location;
  const here = `${appPath(pathname)}${search}`;

  // Pairing only: pair this browser with a fresh invite, as a person would.
  if (auth.getState().providers.every((item) => item.kind === "pairing")) {
    await auth.signIn("pairing", here, {
      kind: "pairing",
      invite: mintSampleInvite(),
      label: "Mock browser",
    });

    return;
  }

  await auth.signIn("dev", here);
}
