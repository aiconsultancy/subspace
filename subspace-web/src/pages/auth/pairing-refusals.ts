import type { PairingRefusal } from "@/lib/pairing/refusals.ts";

export interface RefusalText {
  readonly title: string;
  readonly body: string;
}

/** What each refusal means for the person, in neutral words. */
export const refusalTexts: Readonly<Record<PairingRefusal, RefusalText>> = {
  invalidInvite: {
    title: "That is not a pairing invite",
    body: "An invite is one line that starts with spair1. and is 71 characters long. Copy it again and paste the whole line.",
  },
  invalidRequest: {
    title: "Subspace did not accept this browser’s details",
    body: "It could not read the request or this browser’s certificate. Check the device name, then try again. If it keeps happening, tell a Subspace administrator.",
  },
  inviteUnusable: {
    title: "This invite cannot be used",
    body: "It may have expired, been used, or been replaced. Create a fresh browser invite from a device that’s signed in, or ask a Subspace administrator for a replacement.",
  },
  credentialConflict: {
    title: "This browser’s key is already registered",
    body: "Try again: each attempt makes a new key. Your invite has not been used.",
  },
  unavailable: {
    title: "Pairing is not available",
    body: "This Subspace does not pair browsers. Sign in another way, or ask a Subspace administrator.",
  },
  unsupportedBrowser: {
    title: "This browser cannot make a suitable key",
    body: "Pairing needs Ed25519 or P-256 keys from the browser. Use a current version of Chrome, Edge, Firefox or Safari.",
  },
  storageUnavailable: {
    title: "This browser cannot keep the key",
    body: "Pairing needs this site to store a key in the browser. Private windows and some privacy settings prevent that; use a normal window.",
  },
  network: {
    title: "Subspace could not be reached",
    body: "Check your connection, then try again. The invite was not sent.",
  },
  unconfirmed: {
    title: "Subspace did not confirm the pairing",
    body: "The invite may have worked. Try again with the same invite: this browser kept its key and checks with Subspace first.",
  },
};

/** The sign-in notices, for the pairing page that shows both. */
export { signInNotices } from "./sign-in-notices.ts";
