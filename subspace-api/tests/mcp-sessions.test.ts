import { expect, test } from "bun:test";
import { Redacted } from "effect";
import { issueSession, isSession, sessionLifetimeSeconds } from "../src/mcp-sessions";

const secret = Redacted.make("example-mcp-session-secret-of-32-bytes");
const member = "00000000-0000-4000-8000-000000000001";
const now = Date.UTC(2026, 11, 11, 9);
const lifetime = sessionLifetimeSeconds * 1000;

test("a session ID is visible ASCII, unique, and serves its member until it expires", () => {
  const session = issueSession(secret, member, now);
  expect(session).toMatch(/^[\x21-\x7e]+$/u);
  expect(issueSession(secret, member, now)).not.toBe(session);
  expect(isSession(secret, session, member, now)).toBe(true);
  expect(isSession(secret, session, member, now + lifetime - 1)).toBe(true);
  expect(isSession(secret, session, member, now + lifetime)).toBe(false);
});

test("a session ID is refused for another member, under another secret, or altered", () => {
  const session = issueSession(secret, member, now);
  expect(isSession(secret, session, "00000000-0000-4000-8000-000000000002", now)).toBe(false);
  const other = Redacted.make("another-mcp-session-secret-of-32-bytes");
  expect(isSession(other, session, member, now)).toBe(false);
  const [nonce = "", expires = "", signature = ""] = session.split(".");
  // The signature is compared as text, so a change to its encoding's spare bits is refused too.
  const flip = (text: string) => text.slice(0, -1) + (text.endsWith("A") ? "B" : "A");
  for (const altered of [
    `${nonce}.${Number(expires) + 60}.${signature}`,
    `${flip(nonce)}.${expires}.${signature}`,
    `${nonce}.${expires}.${flip(signature)}`,
    `${nonce}.${expires}`,
    `${session}.`,
    ` ${session}`,
    "",
  ]) {
    expect([altered, isSession(secret, altered, member, now)]).toEqual([altered, false]);
  }
});
