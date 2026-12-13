import { useRouter } from "@tanstack/react-router";
import {
  useCallback,
  useEffect,
  useEffectEvent,
  useRef,
  useState,
} from "react";

import type { RouterHistory } from "@tanstack/react-router";

const searchDelayMs = 300;

/** Owns a filter's draft until it is applied or cleared with the other filters. */
export function useSearchDraft(
  value: string,
  onSearch: (text: string) => void,
) {
  return useDraftController(value, onSearch, null);
}

/** A draft kept in the address, cancelled as soon as history leaves its page. */
export function useUrlSearchDraft(
  value: string,
  onSearch: (text: string) => void,
) {
  return useDraftController(value, onSearch, useRouter().history);
}

/**
 * The one owner of a draft's timer and every way it is cancelled: a reset
 * or clear, the controller or its field unmounting, and, for an address
 * draft, history leaving the page or moving Back or Forward.
 */
function useDraftController(
  value: string,
  onSearch: (text: string) => void,
  history: RouterHistory | null,
) {
  const [draft, setDraft] = useState({
    value,
    text: value,
    submitted: value,
    editing: false,
  });

  const pendingSearch = useRef<ReturnType<typeof setTimeout>>(undefined);
  const sourcePath = useRef(history?.location.pathname);
  const { text, submitted, editing } = draft;

  const reset = useCallback((next?: string) => {
    clearTimeout(pendingSearch.current);
    setDraft(({ value: applied }) => {
      const restored = next ?? applied;

      return {
        value: applied,
        text: restored,
        submitted: restored,
        editing: false,
      };
    });
  }, []);

  if (value !== draft.value) {
    // A draft that is waiting to be submitted wins over an older navigation.
    setDraft(
      editing
        ? { ...draft, value }
        : { value, text: value, submitted: value, editing: false },
    );
  }

  function submit(input: string) {
    if (!editing) return;

    clearTimeout(pendingSearch.current);

    const search = input.trim();

    setDraft({ ...draft, submitted: search, editing: false });

    const onSourcePage =
      history === null || history.location.pathname === sourcePath.current;

    if (onSourcePage && (search !== value || search !== submitted))
      onSearch(search);
  }

  const submitLater = useEffectEvent(submit);

  useEffect(() => {
    if (!editing) return;

    const timer = setTimeout(() => {
      submitLater(text);
    }, searchDelayMs);

    pendingSearch.current = timer;

    return () => {
      clearTimeout(timer);
    };
  }, [text, editing]);

  useEffect(
    () =>
      history?.subscribe(({ location, action }) => {
        if (
          location.pathname !== sourcePath.current ||
          (action.type !== "PUSH" && action.type !== "REPLACE")
        )
          reset();
      }),
    [history, reset],
  );

  // The field's ref: when the field unmounts, its queued search goes too.
  const field = useCallback(
    () => () => {
      reset();
    },
    [reset],
  );

  return {
    text,
    field,
    edit: (next: string) => {
      setDraft({ ...draft, text: next, editing: true });
    },
    submit: () => {
      submit(text);
    },
    clear: () => {
      reset("");
    },
  };
}

export type SearchDraft = ReturnType<typeof useDraftController>;
