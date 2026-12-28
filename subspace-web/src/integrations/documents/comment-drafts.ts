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
import { createUnloadWarning } from "@/lib/unload-warning.ts";

import { useWriteDocumentComment } from "./comment-writes.ts";

import type { Services } from "@/app/services.ts";
import type { DocumentCommentWrite } from "./comment-writes.ts";
import type { DocumentComment } from "./comments.ts";

export interface CommentDraft {
  readonly text: string;
  /** What the text was when it was opened. */
  readonly original: string;
  readonly passage: DocumentComment["passage"];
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

/** What is being written: a new comment, a reply, or a comment's edit. */
export type CommentTarget =
  | { readonly on: "document" }
  | { readonly on: "edit" | "reply"; readonly comment: string };

function draftKey(documentId: string, target: CommentTarget) {
  return [
    documentId,
    target.on,
    target.on === "document" ? "" : target.comment,
  ].join(" ");
}

/** The write that saves a draft. */
function writeOf(
  target: CommentTarget,
  { text: body, passage, version }: CommentDraft,
): DocumentCommentWrite {
  switch (target.on) {
    case "document": {
      return { action: "add", body, passage };
    }

    case "reply": {
      return { action: "reply", root: target.comment, body };
    }

    case "edit": {
      return { action: "edit", id: target.comment, version, body };
    }
  }
}

const isUnsaved = ({ text, original, sending }: CommentDraft) =>
  sending || (text !== original && text.trim() !== "");

export function createCommentDrafts() {
  const drafts = externalStore<ReadonlyMap<string, CommentDraft>>(new Map());
  const warnOnUnload = createUnloadWarning();

  const put = (next: ReadonlyMap<string, CommentDraft>) => {
    drafts.set(next);
    warnOnUnload([...next.values()].some((draft) => isUnsaved(draft)));
  };

  const set = (key: string, draft: CommentDraft) => {
    put(new Map(drafts.get()).set(key, draft));
  };

  const close = (key: string) => {
    put(new Map([...drafts.get()].filter(([other]) => other !== key)));
  };

  return {
    /** Undefined while nothing is being written there. */
    get: (key: string) => drafts.get().get(key),
    subscribe: drafts.subscribe,
    /** Begins or changes a draft, but never one that is being sent. */
    change: (key: string, changes: Partial<Omit<CommentDraft, "sending">>) => {
      const draft = drafts.get().get(key) ?? empty;

      if (!draft.sending) set(key, { ...draft, ...changes });
    },
    close,
    /**
     * Sends the draft, closes it, and gives what was saved. After a refusal
     * the draft is still there, and it gives null. So it does when the answer
     * comes after the session, whose drafts are gone: the next person may be
     * writing in the same place by then.
     */
    send: async (
      key: string,
      deliver: (draft: CommentDraft) => Promise<DocumentComment>,
    ) => {
      const draft = drafts.get().get(key);

      if (draft === undefined || draft.sending) return null;

      const sent = { ...draft, sending: true, problem: null };
      const waits = () => drafts.get().get(key) === sent;

      set(key, sent);

      try {
        const saved = await deliver(draft);

        if (!waits()) return null;

        close(key);

        return saved;
      } catch (error) {
        const failure = toApiError(error);

        if (waits())
          set(key, {
            ...draft,
            // Saving it again then means: over the newer version.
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

/** What the person is writing at `target`. */
export function useCommentDraft(documentId: string, target: CommentTarget) {
  const drafts = commentDraftsFor(useServices());
  const key = draftKey(documentId, target);

  return {
    /** Undefined while nothing is being written there. */
    draft: useSyncExternalStore(drafts.subscribe, () => drafts.get(key)),
    change: (changes: Parameters<typeof drafts.change>[1]) => {
      drafts.change(key, changes);
    },
    close: () => {
      drafts.close(key);
    },
  };
}

/** Sends what the person wrote at `target`, which alone decides how it is saved. */
export function useSendCommentDraft(documentId: string, target: CommentTarget) {
  const drafts = commentDraftsFor(useServices());
  const write = useWriteDocumentComment(documentId);

  return async () =>
    drafts.send(draftKey(documentId, target), async (draft) =>
      write.mutateAsync(writeOf(target, draft)),
    );
}
