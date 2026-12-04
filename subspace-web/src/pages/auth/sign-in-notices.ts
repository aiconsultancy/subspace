import type { AuthNotice } from "@/lib/auth/session.ts";

/** What the sign-in and pairing pages say about why the person is there. */
export const signInNotices: Readonly<Record<AuthNotice, string>> = {
  accountChanged:
    "Someone else signed in to Subspace in another tab of this browser, so this tab was signed out. Sign in again to continue.",
  expired:
    "Your sign-in has expired, or Subspace did not accept it. Sign in again to continue.",
  cancelled: "Sign-in was cancelled.",
  failed:
    "Sign-in did not complete. Try again, and ask a Subspace administrator if it keeps failing.",
  pairingChanged:
    "Subspace did not accept this browser’s key because its pairing settings have changed: pairing was turned off, or Subspace moved to a new address. This browser keeps its key; reload the page to try it again later, or sign in another way.",
  signedOutElsewhere:
    "You were signed out in another tab of this browser. Sign in again to continue.",
  unpaired:
    "This browser is no longer paired: Subspace did not accept its key. The device may have been removed, or your account can no longer sign in this way. Pair it again with a new invite.",
};
