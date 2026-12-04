/**
 * Whether this browser issued a pairing invite that may still be pending.
 * Revoking a device revokes the invites it issued, so a paired browser that
 * signs out keeps its device while one may be waiting to be used. Only the
 * expiry time is kept, in `localStorage`; never the invite.
 */
const storageKey = "subspace.pairing.inviteIssuedUntil";

/** Notes that an invite issued here works until `expiresAt` (ISO time). */
export function noteInviteIssued(expiresAt: string) {
  const until = Date.parse(expiresAt);

  if (Number.isNaN(until)) return;

  try {
    globalThis.localStorage.setItem(storageKey, String(until));
  } catch {
    // Storage can be blocked; sign-out then revokes as usual.
  }
}

/** True while an invite issued here may still be unused. */
export function inviteStillPending(now: number) {
  try {
    const until = Number(globalThis.localStorage.getItem(storageKey));

    return Number.isFinite(until) && until > now;
  } catch {
    return false;
  }
}
