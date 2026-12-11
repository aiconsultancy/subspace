import { createHmac, randomBytes, timingSafeEqual } from "node:crypto";
import { Redacted } from "effect";

/**
 * Streamable HTTP sessions for MCP Apps. A client declares the extension only in `initialize`, so
 * a session ID records that its host did: `initialize` returns one only when MCP Apps is
 * negotiated, and later requests use the view only through it. The ID keeps no server state, so
 * any replica with the same secret accepts it. It is bound to the member and expires, signed with
 * HMAC-SHA256 over a random nonce, the expiry and the member's ID, which it does not carry.
 *
 * Signing is no access control: any client may start a session that declares the extension. It
 * makes the session a faithful record of what this member's host declared, recently, at
 * `initialize`, so this server honours only sessions it issued. See
 * docs/changes/mcp-apps/README.md.
 */

/** The request and response header, as Effect gives header names: in lower case. */
export const sessionHeader = "mcp-session-id";

/** How long a session lasts before the client must start a new one. */
export const sessionLifetimeSeconds = 24 * 60 * 60;

const purpose = "subspace-mcp-session:v1:";
const shape = /^([\w-]{22})\.(\d{10})\.([\w-]{43})$/u;

type Secret = Redacted.Redacted<string>;

const signature = (secret: Secret, nonce: string, expires: string, memberId: string) =>
  createHmac("sha256", Redacted.value(secret))
    .update(`${purpose}${nonce}.${expires}.${memberId}`)
    .digest("base64url");

/** A new session ID for the member, valid for `sessionLifetimeSeconds` from `now`. */
export function issueSession(secret: Secret, memberId: string, now: number) {
  const nonce = randomBytes(16).toString("base64url");
  const expires = String(Math.floor(now / 1000) + sessionLifetimeSeconds);
  return `${nonce}.${expires}.${signature(secret, nonce, expires, memberId)}`;
}

/**
 * Whether `session` is an ID this secret signed for the member that has not expired at `now`. The
 * signature is compared in its canonical encoding, in constant time.
 */
export function isSession(secret: Secret, session: string, memberId: string, now: number) {
  const [, nonce, expires, given] = shape.exec(session) ?? [];
  if (!nonce || !expires || !given) return false;
  const expected = signature(secret, nonce, expires, memberId);
  return timingSafeEqual(Buffer.from(expected), Buffer.from(given)) && Number(expires) * 1000 > now;
}
