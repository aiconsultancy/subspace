import { useEffect, useEffectEvent, useRef, useState } from "react";

import { maxSearchLength } from "@/integrations/issues/query.ts";

const searchDelayMs = 300;

export interface SearchBoxProps {
  readonly placeholder: string;
  readonly onSearch: (text: string) => void;
}

/** The list's search: applies 300 ms after typing stops, or at once on Enter. */
export function SearchBox({ placeholder, onSearch }: SearchBoxProps) {
  const [text, setText] = useState("");
  const applied = useRef("");

  const apply = (value: string) => {
    if (applied.current === value) return;

    applied.current = value;
    onSearch(value);
  };

  const applyLater = useEffectEvent(apply);

  useEffect(() => {
    const timer = setTimeout(() => {
      applyLater(text);
    }, searchDelayMs);

    return () => {
      clearTimeout(timer);
    };
  }, [text]);

  return (
    <input
      type="search"
      aria-label="Search issues"
      placeholder={placeholder}
      maxLength={maxSearchLength}
      value={text}
      onChange={(event) => {
        setText(event.target.value);
      }}
      onKeyDown={(event) => {
        if (event.key !== "Enter") return;

        event.preventDefault();
        apply(text);
      }}
      className="h-8 w-[280px] max-w-full rounded-md border border-input bg-background px-2.5 text-[13px] text-foreground placeholder:text-muted-foreground focus-visible:outline-2 focus-visible:outline-solid focus-visible:outline-ring"
    />
  );
}
