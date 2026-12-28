import { useCallback, useMemo, useState } from "react";

import type {
  PageChrome,
  PageChromeContextValue,
} from "@/components/patterns/page-chrome.ts";

function sameChrome(left: PageChrome | null, right: PageChrome | null) {
  return (
    left?.title === right?.title &&
    left?.description === right?.description &&
    left?.width === right?.width
  );
}

/**
 * The shell's side of `PageHeader`: the current page's title, description
 * and width, and the elements that receive its actions and tabs.
 */
export function usePageChrome() {
  const [chrome, setChrome] = useState<PageChrome | null>(null);
  const [actionsSlot, setActionsSlot] = useState<HTMLDivElement | null>(null);
  const [tabsSlot, setTabsSlot] = useState<HTMLDivElement | null>(null);

  const publish = useCallback((next: PageChrome | null) => {
    setChrome((current) => (sameChrome(current, next) ? current : next));
  }, []);

  const context: PageChromeContextValue = useMemo(
    () => ({ publish, actionsSlot, tabsSlot }),
    [publish, actionsSlot, tabsSlot],
  );

  return { chrome, context, setActionsSlot, setTabsSlot };
}
