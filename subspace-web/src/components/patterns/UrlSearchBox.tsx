import {
  useEffect,
  useEffectEvent,
  useImperativeHandle,
  useRef,
  useState,
} from "react";

import { Input } from "@/components/ui/input.tsx";

import type { Ref } from "react";

const searchDelayMs = 300;

export interface UrlSearchBoxHandle {
  reset: () => void;
}

interface UrlSearchBoxProps {
  readonly ref?: Ref<UrlSearchBoxHandle>;
  readonly label: string;
  readonly placeholder?: string;
  readonly value: string;
  readonly onSearch: (text: string) => void;
  readonly maxLength?: number;
  readonly className?: string;
}

/** Controlled search, applied after typing or immediately on Enter. */
export function UrlSearchBox({
  ref,
  label,
  placeholder = label,
  value,
  onSearch,
  maxLength,
  className,
}: UrlSearchBoxProps) {
  const [draft, setDraft] = useState({
    value,
    text: value,
    submitted: value,
    editing: false,
  });

  const pendingSearch = useRef<ReturnType<typeof setTimeout>>(undefined);
  const { text, submitted, editing } = draft;

  useImperativeHandle(
    ref,
    () => ({
      reset() {
        clearTimeout(pendingSearch.current);
        setDraft({ value, text: "", submitted: "", editing: false });
      },
    }),
    [value],
  );

  if (value !== draft.value) {
    // A draft that is waiting to be submitted wins over an older navigation.
    setDraft(
      editing
        ? { ...draft, value }
        : { value, text: value, submitted: value, editing: false },
    );
  }

  function apply(input: string) {
    if (!editing) return;

    clearTimeout(pendingSearch.current);

    const search = input.trim();

    setDraft({ ...draft, submitted: search, editing: false });

    if (search !== value || search !== submitted) onSearch(search);
  }

  const applyLater = useEffectEvent(apply);

  useEffect(() => {
    if (!editing) return;

    const timer = setTimeout(() => {
      applyLater(text);
    }, searchDelayMs);

    pendingSearch.current = timer;

    return () => {
      clearTimeout(timer);
    };
  }, [text, editing]);

  return (
    <Input
      type="search"
      aria-label={label}
      placeholder={placeholder}
      className={className}
      maxLength={maxLength}
      value={text}
      onChange={(event) => {
        setDraft({ ...draft, text: event.target.value, editing: true });
      }}
      onKeyDown={(event) => {
        if (event.key !== "Enter") return;

        event.preventDefault();
        apply(text);
      }}
    />
  );
}
