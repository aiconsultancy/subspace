import {
  createContext,
  use,
  useCallback,
  useEffect,
  useSyncExternalStore,
} from "react";

import { useServices } from "@/app/services-context.ts";

import { fleetChatsFor } from "./fleet-chats.ts";

import type { ChatClient } from "@/lib/irc/chat-client.ts";
import type { ChatFleet, FleetChats } from "./fleet-chats.ts";

const stop = () => null;

/** Listens to nothing, where no chat is open. */
const none = () => stop;

/** The open chats; null outside the pages that keep them open. */
export const ChatsContext = createContext<FleetChats | null>(null);

/**
 * Keeps a chat open with each of `fleets` while the page is shown. An access
 * change closes them all; they open again once `readAt` says that the
 * person's fleets were read anew.
 */
export function useFleetChats(fleets: readonly ChatFleet[], readAt: number) {
  const chats = fleetChatsFor(useServices());

  useEffect(() => chats.start(), [chats]);

  useEffect(() => {
    chats.follow(fleets, readAt);
  }, [chats, fleets, readAt]);

  return chats;
}

/** A fleet's chat; null while there is none. */
export function useChat(fleetId: string): ChatClient | null {
  const chats = use(ChatsContext);

  return useSyncExternalStore(
    chats?.subscribe ?? none,
    () => chats?.get(fleetId) ?? null,
  );
}

export function useChatStatus(chat: ChatClient | null) {
  return useSyncExternalStore(
    chat?.subscribe ?? none,
    () => chat?.getStatus() ?? null,
  );
}

/** What there is to show of a channel; null while its chat is not open. */
export function useChannelView(chat: ChatClient | null, channel: string) {
  return useSyncExternalStore(
    chat?.subscribe ?? none,
    () => chat?.getChannel(channel) ?? null,
  );
}

/**
 * Every open chat, for a component that shows several; renders on any change.
 * The menu, which is outside the pages that open them, reads them here too.
 */
export function useAllChats() {
  const chats = fleetChatsFor(useServices());

  useSyncExternalStore(chats.subscribe, chats.getVersion);

  return chats;
}

/** The message being written under `key`, and how to change it. */
export function useChatDraft(key: string) {
  const { chatDrafts } = useServices();

  const text = useSyncExternalStore(chatDrafts.subscribe, () =>
    chatDrafts.get(key),
  );

  const write = useCallback(
    (next: string) => {
      chatDrafts.set(key, next);
    },
    [chatDrafts, key],
  );

  return [text, write] as const;
}
