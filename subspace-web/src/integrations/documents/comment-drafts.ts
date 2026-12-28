/**
 * What the person is writing about documents: comments, replies and edits.
 * It lives outside the page, in memory only, so that a refresh, a refusal, a
 * change of access or a visit to another page loses no text. It ends with the
 * session, and the browser asks before the tab is closed on it.
 */
import { useSyncExternalStore } from "react";

import { useServices } from "@/app/services-context.ts";
import { toApiError } from "@/lib/api/errors.ts";
import { commentProblem } from "@/lib/comment-problem.ts";
import { externalStore } from "@/lib/external-store.ts";
import { oncePer } from "@/lib/once-per.ts";

import type { Services } from "@/app/services.ts";
import type { DocumentComment, NewPassage } from "./comments.ts";

export interface CommentDraft {
  readonly text: string;
  /** What the text was when it was opened or last sent. */
  readonly original: string;
  readonly passage: NewPassage | null;
  /** The version of the comment that an edit changes. */
  readonly version: number;
  readonly sending: boolean;
  /** Why it was not saved. */
  readonly problem: string | null;
}

const empty: CommentDraft = {
  text: "",
  original: "",
  passage: null,
  version: 0,
  sending: false,
  problem: null,
};

export type CommentTarget =
  | { readonly on: "document" }
  | { readonly on: "edit" | "reply"; readonly comment: string };

/** Names what is being written: a new comment, a reply, or a comment's edit. */
export function commentDraftKey(documentId: string, target: CommentTarget) {
  return [
    documentId,
    target.on,
    target.on === "document" ? "" : target.comment,
  ].join(" ");
}

const isUnsaved = ({ text, original, sending }: CommentDraft) =>
  sending || (text !== original && text.trim() !== "");

function warnOnUnload(event: BeforeUnloadEvent) {
  event.preventDefault();
}

export function createCommentDrafts() {
  const drafts = externalStore<ReadonlyMap<string, CommentDraft>>(new Map());

  const put = (next: ReadonlyMap<string, CommentDraft>) => {
    drafts.set(next);

    if ([...next.values()].some((draft) => isUnsaved(draft)))
      globalThis.addEventListener("beforeunload", warnOnUnload);
    else globalThis.removeEventListener("beforeunload", warnOnUnload);
  };

  const set = (key: string, draft: CommentDraft) => {
    put(new Map(drafts.get()).set(key, draft));
  };

  const close = (key: string) => {
    put(new Map([...drafts.get()].filter(([other]) => other !== key)));
  };

  /** After an answer. A draft that is gone, with its session, stays gone. */
  const settle = (key: string, changes: Partial<CommentDraft>) => {
    const draft = drafts.get().get(key);

    if (draft?.sending) set(key, { ...draft, ...changes, sending: false });
  };

  return {
    /** Undefined while nothing is being written there. */
    get: (key: string) => drafts.get().get(key),
    subscribe: drafts.subscribe,
    /** Begins or changes a draft. */
    change: (
      key: string,
      changes: Partial<Omit<CommentDraft, "problem" | "sending">>,
    ) => {
      set(key, { ...(drafts.get().get(key) ?? empty), ...changes });
    },
    close,
    /**
     * Sends the draft, closes it and gives what was saved. What was typed in
     * the meantime stays, as does everything after a refusal, which gives
     * null.
     */
    send: async (
      key: string,
      deliver: (draft: CommentDraft) => Promise<DocumentComment>,
    ) => {
      const draft = drafts.get().get(key);

      if (draft === undefined || draft.sending) return null;

      set(key, { ...draft, sending: true, problem: null });

      try {
        const saved = await deliver(draft);
        const { version } = saved;

        if (drafts.get().get(key)?.text === draft.text) close(key);
        else settle(key, { original: draft.text, passage: null, version });

        return saved;
      } catch (error) {
        const failure = toApiError(error);

        // Saving it again then means: over the newer version.
        settle(key, {
          version: failure.currentVersion ?? draft.version,
          problem: commentProblem(failure),
        });

        return null;
      }
    },
    clear: () => {
      put(new Map());
    },
  };
}

const commentDraftsFor = oncePer((services: Services) => {
  const drafts = createCommentDrafts();

  services.sessionResets.register(drafts.clear);

  return drafts;
});

export function useCommentDrafts() {
  return commentDraftsFor(useServices());
}

/** The draft of `key` as it changes, and undefined while there is none. */
export function useCommentDraft(key: string) {
  const drafts = useCommentDrafts();

  return useSyncExternalStore(drafts.subscribe, () => drafts.get(key));
}
