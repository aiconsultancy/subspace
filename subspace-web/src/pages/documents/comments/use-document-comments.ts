import { useCallback, useState } from "react";
import { flushSync } from "react-dom";

import {
  commentDraftKey,
  useCommentDrafts,
} from "@/integrations/documents/comment-drafts.ts";
import {
  focusInView,
  useCommentChoice,
  useTargetComment,
} from "@/lib/hooks/use-comment-anchor.ts";
import { useSideTab } from "@/pages/documents/use-side-tab.ts";

import { useCommenting } from "./use-commenting.ts";
import { usePlacedThreads } from "./use-placed-threads.ts";

import type { ProjectDocument } from "@/integrations/documents/types.ts";
import type { Passage } from "@/lib/markdown/passages.ts";

function focusFound(selector: string, block: ScrollLogicalPosition) {
  const element = document.querySelector<HTMLElement>(selector);

  if (element) focusInView(element, block);
}

/**
 * The comments on a document, for the column beside it and for its text. The
 * text has marks, and offers a comment on a passage, while it is `latest`:
 * the published revision that is the newest.
 */
export function useDocumentComments(record: ProjectDocument, latest: boolean) {
  const { id: documentId, revisionNumber: revision } = record;
  const drafts = useCommentDrafts();
  const placed = usePlacedThreads(record, latest);
  const commenting = useCommenting(record);
  const [tab, setTab] = useSideTab(documentId);
  const target = useTargetComment();
  const [active, setActive] = useCommentChoice<string>(target);
  const [started, setStarted] = useState(0);

  const linked = placed.threads.find(({ root, replies }) =>
    [root, ...replies].some(({ id }) => id === target),
  );

  /** Shows a thread and moves there. */
  const showThread = useCallback(
    (id: string) => {
      flushSync(() => {
        setTab("comments");
        setActive(id);
      });
      focusFound(`#thread-${id}`, "nearest");
    },
    [setTab, setActive],
  );

  return {
    ...placed,
    ...commenting,
    documentId,
    revision,
    tab,
    setTab,
    /** The thread that the person is at. */
    active: active ?? linked?.root.id ?? null,
    reach: setActive,
    showThread,
    /** Moves to a thread's mark in the text. */
    showMark: (id: string) => {
      focusFound(`[data-mark="${id}"]`, "center");
    },
    /** Counts the new comments begun from the text: each moves to the form. */
    started,
    /** Begins a comment on a passage, or on the whole document. What was typed stays. */
    handleStart: (passage: Passage | null) => {
      drafts.change(commentDraftKey(documentId, { on: "document" }), {
        passage: passage && { ...passage, revisionNumber: revision },
      });
      flushSync(() => {
        setTab("comments");
        setStarted((count) => count + 1);
      });
    },
  };
}

export type DocumentComments = ReturnType<typeof useDocumentComments>;
