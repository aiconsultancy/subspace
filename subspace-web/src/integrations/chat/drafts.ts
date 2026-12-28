import { externalStore } from "@/lib/external-store.ts";
import { oncePer } from "@/lib/once-per.ts";

import { placeKey } from "./chat-place.ts";

import type { Services } from "@/app/services.ts";
import type { ChatLine, SendResult } from "@/lib/irc/model.ts";
import type { ChatPlace } from "./chat-place.ts";

/** Names the box for a channel's messages, or the one for a thread's replies. */
export const chatDraftKey = (place: ChatPlace, thread: string | null) =>
  JSON.stringify([placeKey(place), thread]);

/** A message that was handed to the chat and is not known to have arrived. */
export interface UnsentMessage {
  /** Goes with the message, which the server gives back with it. */
  readonly id: string;
  readonly text: string;
  /** Null while it is under way. */
  readonly result: Exclude<SendResult, { readonly status: "sent" }> | null;
}

/** What a box holds; another object once any of it changes. */
export interface ChatDraft {
  readonly text: string;
  /** Oldest first. */
  readonly unsent: readonly UnsentMessage[];
}

const empty: ChatDraft = { text: "", unsent: [] };

/** Both texts, the first one above the other. */
export const joinTexts = (first: string, second: string) =>
  [first, second].filter(Boolean).join("\n");

/**
 * The messages being written, by where they would go, and those that did not
 * arrive. They stay while the person moves between pages, in memory only, and
 * end with the session.
 */
export function createChatDrafts() {
  const drafts = externalStore<ReadonlyMap<string, ChatDraft>>(new Map());

  /** The box that is to take the focus. */
  const wanted = externalStore<string | null>(null);

  const read = (key: string) => drafts.get().get(key) ?? empty;

  const change = (key: string, changes: Partial<ChatDraft>) => {
    const next = new Map(drafts.get());
    const draft = { ...read(key), ...changes };

    if (draft.text === "" && draft.unsent.length === 0) next.delete(key);
    else next.set(key, draft);

    drafts.set(next);
  };

  /** Puts `messages` in the place of an unsent one, wherever it is by now. */
  const replace = (id: string, messages: readonly UnsentMessage[]) => {
    for (const [key, { unsent }] of drafts.get())
      if (unsent.some((message) => message.id === id))
        change(key, {
          unsent: unsent.flatMap((message) =>
            message.id === id ? messages : [message],
          ),
        });
  };

  return {
    get: read,
    subscribe: drafts.subscribe,
    set: (key: string, text: string) => {
      change(key, { text });
    },
    /** Holds `text` as unsent until `deliver` says that it has arrived. */
    send: async (
      key: string,
      text: string,
      deliver: (id: string) => Promise<SendResult>,
    ) => {
      const message: UnsentMessage = {
        id: crypto.randomUUID(),
        text,
        result: null,
      };

      change(key, { unsent: [...read(key).unsent, message] });

      const result = await deliver(message.id);

      replace(
        message.id,
        result.status === "sent" ? [] : [{ ...message, result }],
      );
    },
    /** Forgets an unsent message. */
    discard: (id: string) => {
      replace(id, []);
    },
    /** Forgets the unsent messages that are among `lines` after all. */
    settle: (lines: readonly ChatLine[]) => {
      for (const { id } of [...drafts.get().values()].flatMap(
        ({ unsent }) => unsent,
      ))
        if (lines.some(({ sentId }) => sentId === id)) replace(id, []);
    },
    /** Adds what is held under `from` to what is under `to`. */
    move: (from: string, to: string) => {
      const { text, unsent } = read(from);

      if (text !== "" || unsent.length > 0) {
        change(from, empty);
        change(to, {
          text: joinTexts(read(to).text, text),
          unsent: [...read(to).unsent, ...unsent],
        });
      }

      if (wanted.get() === from) wanted.set(to);
    },
    /** Has the box of `key` take the focus once, now or when it is shown. */
    askFocus: wanted.set,
    /** Listens for a box that is to take the focus. */
    onAskFocus: wanted.subscribe,
    /** Whether the box of `key` is to take the focus; true only once. */
    takeFocus: (key: string) => {
      if (wanted.get() !== key) return false;

      wanted.set(null);

      return true;
    },
    clear: () => {
      drafts.set(new Map());
      wanted.set(null);
    },
  };
}

/** The drafts of these services, which end with the person's session. */
export const chatDraftsFor = oncePer((services: Services) => {
  const drafts = createChatDrafts();

  services.sessionResets.register(drafts.clear);

  return drafts;
});
