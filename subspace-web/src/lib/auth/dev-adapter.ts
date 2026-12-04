import { isRecord } from "@/lib/is-record.ts";
import { readStored, writeStored } from "@/lib/storage.ts";

import { AuthenticationRequiredError } from "./adapter.ts";

import type { AuthAccount, AuthAdapter, SignInDetails } from "./adapter.ts";

const storageKey = "subspace.auth.dev";

interface DevSession {
  readonly accessToken: string;
  readonly expiresAt: number;
  readonly name: string | null;
  readonly email: string | null;
}

function readSession(): DevSession | null {
  const raw = readStored("session", storageKey);

  if (raw === null) return null;

  try {
    const value: unknown = JSON.parse(raw);

    if (!isRecord(value)) return null;

    const { accessToken, expiresAt, name, email } = value;

    if (typeof accessToken !== "string" || typeof expiresAt !== "number")
      return null;

    return {
      accessToken,
      expiresAt,
      name: typeof name === "string" ? name : null,
      email: typeof email === "string" ? email : null,
    };
  } catch {
    return null;
  }
}

function forget() {
  writeStored("session", storageKey, null);
}

function accountOf(session: DevSession): AuthAccount {
  return { name: session.name, username: session.email };
}

function blankToNull(value: string | undefined) {
  const trimmed = value?.trim() ?? "";

  return trimmed === "" ? null : trimmed;
}

/**
 * Development sign-in: `POST /api/v1/auth/dev/token`, which the API offers
 * only when development sign-in is on and only to a local browser origin.
 * The token lives in `sessionStorage` until it expires.
 */
export function createDevAdapter(now: () => number = Date.now): AuthAdapter {
  return {
    kind: "dev",

    initialise() {
      const session = readSession();

      if (!session || session.expiresAt <= now()) {
        forget();

        return null;
      }

      return accountOf(session);
    },

    async signIn(details?: SignInDetails) {
      const dev = details?.kind === "dev" ? details : undefined;
      const name = blankToNull(dev?.name);
      const email = blankToNull(dev?.email);

      const response = await fetch(
        new URL("/api/v1/auth/dev/token", globalThis.location.origin),
        {
          method: "POST",
          headers: {
            Accept: "application/json",
            "Content-Type": "application/json",
          },
          // A blank field is left out, so the API uses its own default.
          body: JSON.stringify({
            ...(name !== null && { name }),
            ...(email !== null && { email }),
          }),
        },
      );

      if (!response.ok)
        throw new Error(
          `Development sign-in failed (HTTP ${response.status}).`,
        );

      const body: unknown = await response.json();

      const { accessToken, expiresIn } = isRecord(body) ? body : {};

      if (typeof accessToken !== "string" || typeof expiresIn !== "number")
        throw new TypeError("Development sign-in gave no token.");

      const session: DevSession = {
        accessToken,
        expiresAt: now() + expiresIn * 1000,
        name,
        email,
      };

      if (!writeStored("session", storageKey, JSON.stringify(session)))
        throw new Error("Development sign-in needs session storage.");

      return accountOf(session);
    },

    signOut() {
      forget();
    },

    // The token lives in this tab's `sessionStorage`.
    forgetLocally() {
      forget();
    },

    getAccessToken() {
      const session = readSession();

      if (!session || session.expiresAt <= now()) {
        forget();

        throw new AuthenticationRequiredError();
      }

      return session.accessToken;
    },

    onUnauthorised() {
      forget();

      return "expired";
    },
  };
}
