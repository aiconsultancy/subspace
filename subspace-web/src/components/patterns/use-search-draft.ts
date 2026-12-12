import { useRouter } from "@tanstack/react-router";
import {
  useCallback,
  useEffect,
  useEffectEvent,
  useRef,
  useState,
} from "react";

const searchDelayMs = 300;

/** Owns a filter's draft until it is applied or cleared with the other filters. */
export function useSearchDraft(
  value: string,
  onSearch: (text: string) => void,
) {
  const { history } = useRouter();

  const [draft, setDraft] = useState({
    value,
    text: value,
    submitted: value,
    editing: false,
  });

  const pendingSearch = useRef<ReturnType<typeof setTimeout>>(undefined);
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

  useEffect(
    () =>
      history.subscribe(({ action }) => {
        if (action.type !== "PUSH" && action.type !== "REPLACE") reset();
      }),
    [history, reset],
  );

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

    if (search !== value || search !== submitted) onSearch(search);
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

  return {
    text,
    edit: (next: string) => {
      setDraft({ ...draft, text: next, editing: true });
    },
    submit: () => {
      submit(text);
    },
    clear: () => {
      reset("");
    },
    cancel: reset,
  };
}

export type SearchDraft = ReturnType<typeof useSearchDraft>;
