import { useEffect } from "react";

import { useServices } from "@/app/services-context.ts";
import { chatDraftsFor } from "@/integrations/chat/drafts.ts";

import type { RefObject } from "react";

/** Gives a message box the focus when something asked for it, once. */
export function useAskedFocus(
  field: RefObject<HTMLTextAreaElement | null>,
  key: string,
) {
  const chatDrafts = chatDraftsFor(useServices());

  useEffect(() => {
    const takeFocus = () => {
      const box = field.current;

      if (box === null || !chatDrafts.takeFocus(key)) return;

      box.focus();
      box.setSelectionRange(box.value.length, box.value.length);
    };

    takeFocus();

    return chatDrafts.onAskFocus(takeFocus);
  }, [chatDrafts, field, key]);
}
