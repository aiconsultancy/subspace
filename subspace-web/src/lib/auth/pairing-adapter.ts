import { DevicePairing } from "@/lib/pairing/device-pairing.ts";
import { PairingRefusedError } from "@/lib/pairing/refusals.ts";
import { indexedDbPairingStore } from "@/lib/pairing/store.ts";

import { AuthenticationRequiredError } from "./adapter.ts";

import type { AuthAccount, AuthAdapter, SignInDetails } from "./adapter.ts";
import type { PairedDevice, PairingStore } from "@/lib/pairing/store.ts";

export interface PairingAdapterOptions {
  readonly store?: PairingStore;
  readonly fetch?: typeof globalThis.fetch;
  readonly now?: () => number;
}

/** Forgets the key; when storage has gone away, it is gone with it. */
async function forgetQuietly(pairing: DevicePairing) {
  try {
    await pairing.forget();
  } catch {
    // Nothing is left to forget.
  }
}

function accountOf(device: PairedDevice): AuthAccount {
  return device.account;
}

/**
 * Sign-in with this browser's own key (workstation pairing). It is loaded
 * only when the configuration offers pairing and someone uses it, with the
 * key and certificate code. `signIn` pairs the browser with an invite (the
 * pairing page asks for one). Each `getAccessToken` signs a new
 * device token, since the API accepts a token once.
 */
export function createPairingAdapter(
  options: PairingAdapterOptions = {},
): AuthAdapter {
  const pairing = new DevicePairing({
    store: options.store ?? indexedDbPairingStore(),
    http: {
      fetch:
        options.fetch ?? (async (input, init) => globalThis.fetch(input, init)),
      now: options.now ?? Date.now,
    },
  });

  return {
    kind: "pairing",

    async initialise() {
      try {
        const device = await pairing.restore();

        return device ? accountOf(device) : null;
      } catch {
        return null;
      }
    },

    async signIn(details?: SignInDetails) {
      if (details?.kind !== "pairing")
        throw new TypeError("Pairing this browser needs an invite.");

      const device = await pairing.pair({
        invite: details.invite,
        label: details.label,
      });

      return accountOf(device);
    },

    async signOut() {
      await pairing.signOut();
    },

    /*
     * The other tab revokes the device and forgets its key; this tab drops
     * the key from memory and from storage, while it is still this key.
     */
    async forgetLocally() {
      await forgetQuietly(pairing);
    },

    async getAccessToken() {
      if (!pairing.current()) throw new AuthenticationRequiredError();

      try {
        return await pairing.token();
      } catch (error) {
        if (!(error instanceof PairingRefusedError)) throw error;

        // Pairing was turned off: ask for sign-in, but keep the key.
        throw new AuthenticationRequiredError(
          "Subspace no longer accepts paired browsers.",
          "pairingChanged",
        );
      }
    },

    /** Another tab may have signed out and forgotten the key: read it again. */
    async stillSignedIn() {
      return pairing.stillStored();
    },

    /**
     * A token from this key was refused. The key is forgotten only when a
     * fresh probe and a freshly signed `/me` are refused too; a change of
     * pairing at the API, or no answer, keeps it.
     */
    async onUnauthorised() {
      switch (await pairing.recheck()) {
        case "valid": {
          return null;
        }

        case "revoked": {
          await forgetQuietly(pairing);

          return "unpaired";
        }

        case "changed": {
          return "pairingChanged";
        }

        case "unknown": {
          return "expired";
        }
      }
    },
  };
}
