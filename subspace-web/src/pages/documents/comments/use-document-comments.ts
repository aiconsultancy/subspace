import { useCallback } from "react";
import { flushSync } from "react-dom";

import {
  focusInView,
  useCommentChoice,
  useTargetComment,
} from "@/lib/hooks/use-comment-anchor.ts";
import { useSideTab } from "@/pages/documents/use-side-tab.ts";

import { useCommenting } from "./use-commenting.ts";
import { usePlacedThreads } from "./use-placed-threads.ts";

import type { ProjectDocument } from "@/integrations/documents/types.ts";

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
  const placed = usePlacedThreads(record, latest);
  const commenting = useCommenting(record);
  const [tab, setTab] = useSideTab(documentId);
  const target = useTargetComment();
  const [active, setActive] = useCommentChoice<string>(target);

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
    /** Moves to the form, for a comment begun from the text. */
    handleStart: () => {
      flushSync(() => {
        setTab("comments");
      });
      focusFound("#new-comment textarea", "center");
    },
  };
}

export type DocumentComments = ReturnType<typeof useDocumentComments>;
