/**
 * The demo's chat: the app's own WebSockets are answered in the page, as its
 * `fetch` calls are, by the interceptor that MSW uses in mock mode. Nothing
 * reaches a network.
 */
import { WebSocketInterceptor } from "@mswjs/interceptors/WebSocket";
import { toast } from "sonner";

import { reactTag, unreactTag } from "@/lib/irc/read-line.ts";

import { playChat } from "./chat.ts";
import { readOnlySentence } from "./read-only.ts";

import type { RefuseMessage } from "./irc-server.ts";

/**
 * Refuses everything a visitor says. The app shows the reason beside a message
 * and keeps its text. It does not wait for the answer to a reaction, so a
 * toast says why that one does not appear.
 */
export const refuseMessage: RefuseMessage = ({ tags }) => {
  if (tags.has(reactTag) || tags.has(unreactTag)) toast.error(readOnlySentence);

  return readOnlySentence;
};

/** Puts the in-page chat in front of `WebSocket`. */
export function installInPageChat() {
  const sockets = new WebSocketInterceptor();

  sockets.on("connection", ({ client }) => {
    playChat(client, refuseMessage);
  });
  sockets.apply();
}
