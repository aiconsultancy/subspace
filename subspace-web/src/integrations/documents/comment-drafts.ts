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
  /** What the text was when it was opened or last sent. */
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
     * Sends the draft, and closes it and gives what was saved. It gives null
     * when the draft is still there: with what was typed in the meantime, or
     * with everything after a refusal.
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

        if (drafts.get().get(key)?.text === draft.text) {
          close(key);

          return saved;
        }

        settle(key, { original: draft.text, passage: null, version });

        return null;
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

/** What the person is writing at `target`, which alone decides how it is saved. */
export function useDraft(documentId: string, target: CommentTarget) {
  const drafts = commentDraftsFor(useServices());
  const write = useWriteDocumentComment(documentId);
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
    send: async () =>
      drafts.send(key, async (sent) =>
        write.mutateAsync(writeOf(target, sent)),
      ),
  };
}
