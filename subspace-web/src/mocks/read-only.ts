/**
 * The read-only rule of the public demo: every request that is not a read
 * is refused, in one place and before any handler runs. A write endpoint
 * added later is refused without a change here.
 */
import { problem } from "./http.ts";

const readMethods: ReadonlySet<string> = new Set(["GET", "HEAD", "OPTIONS"]);

/** The requests that read, or sign in, with another method. */
export const readsByPost: ReadonlySet<string> = new Set([
  "POST /api/v1/auth/dev/token",
  "POST /api/v1/me/irc-credential",
  "POST /api/v1/resolve",
]);

/** What the person reads when the demo refuses a change. */
export const readOnlySentence =
  "This is a read-only demo, so nothing is saved. Install Subspace to make changes.";

/**
 * The refusal of a write, or null for a read. It is a 409 without
 * `currentVersion`, which the app reads as "refused, and here is why": it
 * shows the sentence and keeps what the person typed. A 403 would make
 * pages think the person's access had changed, and a 422 that a field was
 * wrong.
 */
export function refuseWrite(request: Request) {
  const { pathname } = new URL(request.url);

  if (
    readMethods.has(request.method) ||
    readsByPost.has(`${request.method} ${pathname}`)
  )
    return null;

  return problem(409, readOnlySentence, { title: "Read-only demo" });
}
