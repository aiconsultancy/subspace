import { randomBytes } from "node:crypto";

/**
 * Streamable HTTP sessions for MCP Apps. A client declares the extension only in `initialize`, so
 * `initialize` returns a session ID only when MCP Apps is negotiated, and later requests are
 * offered the view's answer tool only while they carry one. An ID keeps no server state and needs
 * no secret, so every replica accepts it, and it does not expire. It is no access control, since
 * any client may declare the extension: it keeps the answer tool away from hosts that did not.
 * See docs/changes/mcp-apps/README.md.
 */

/** The request and response header, as Effect gives header names: in lower case. */
export const sessionHeader = "mcp-session-id";

/** A new session ID for a host that declared MCP Apps. */
export const newSession = () => `ui.${randomBytes(16).toString("base64url")}`;

/** Whether `session` is shaped as `newSession` makes them. */
export const isSession = (session: string) => /^ui\.[\w-]{22}$/u.test(session);
