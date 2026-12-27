import { foldName } from "@/lib/irc/names.ts";

import type { Services } from "@/app/services.ts";
import type { ChatLine, SendResult } from "@/lib/irc/model.ts";

/** Names the box for a channel's messages, or the one for a thread's replies. */
export const chatDraftKey = (
  fleetId: string,
  channel: string,
  thread: string | null,
) => JSON.stringify([fleetId, foldName(channel), thread]);

/** A message that was handed to the chat and is not known to have arrived. */
export interface UnsentMessage {
  /** Goes with the message, which the server gives back with it. */
  readonly id: string;
  readonly text: string;
  /** Null while it is under way. */
  readonly result: Exclude<SendResult, { readonly status: "sent" }> | null;
}

interface Draft {
  readonly text: string;
  readonly unsent: readonly UnsentMessage[];
}

const empty: Draft = { text: "", unsent: [] };

/** Both texts, the first one above the other. */
export const joinTexts = (first: string, second: string) =>
  [first, second].filter(Boolean).join("\n");

/**
 * The messages being written, by where they would go, and those that did not
 * arrive. They stay while the person moves between pages, in memory only, and
 * end with the session.
 */
export function createChatDrafts() {
  const drafts = new Map<string, Draft>();
  const listeners = new Set<() => void>();
  let wantsFocus: string | null = null;

  const notify = () => {
    for (const listener of listeners) listener();
  };

  const read = (key: string) => drafts.get(key) ?? empty;

  const change = (key: string, changes: Partial<Draft>) => {
    const draft = { ...read(key), ...changes };

    if (draft.text === "" && draft.unsent.length === 0) drafts.delete(key);
    else drafts.set(key, draft);

    notify();
  };

  /** Puts `messages` in the place of an unsent one, wherever it is by now. */
  const replace = (id: string, messages: readonly UnsentMessage[]) => {
    for (const [key, { unsent }] of drafts)
      if (unsent.some((message) => message.id === id))
        change(key, {
          unsent: unsent.flatMap((message) =>
            message.id === id ? messages : [message],
          ),
        });
  };

  return {
    get: (key: string) => read(key).text,
    getUnsent: (key: string) => read(key).unsent,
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
      for (const { id } of [...drafts.values()].flatMap(({ unsent }) => unsent))
        if (lines.some(({ sentId }) => sentId === id)) replace(id, []);
    },
    /** Adds what is held under `from` to what is under `to`. */
    move: (from: string, to: string) => {
      const moved = drafts.get(from);

      if (wantsFocus === from) wantsFocus = to;

      if (moved === undefined) return;

      drafts.delete(from);
      change(to, {
        text: joinTexts(read(to).text, moved.text),
        unsent: [...read(to).unsent, ...moved.unsent],
      });
    },
    /** Has the box of `key` take the focus once, now or when it is shown. */
    askFocus: (key: string) => {
      wantsFocus = key;
      notify();
    },
    /** Whether the box of `key` is to take the focus; true only once. */
    takeFocus: (key: string) => {
      if (wantsFocus !== key) return false;

      wantsFocus = null;

      return true;
    },
    clear: () => {
      drafts.clear();
      wantsFocus = null;
      notify();
    },
    subscribe: (listener: () => void) => {
      listeners.add(listener);

      return () => {
        listeners.delete(listener);
      };
    },
  };
}

type ChatDrafts = ReturnType<typeof createChatDrafts>;

const sessions = new WeakMap<Services, ChatDrafts>();

/** The drafts of these services, which end with the person's session. */
export function chatDraftsFor(services: Services) {
  const existing = sessions.get(services);

  if (existing !== undefined) return existing;

  const drafts = createChatDrafts();

  services.sessionResets.register(drafts.clear);
  sessions.set(services, drafts);

  return drafts;
}
