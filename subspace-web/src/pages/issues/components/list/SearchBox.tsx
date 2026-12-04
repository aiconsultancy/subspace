import { Input } from "@/components/ui/input.tsx";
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
    <Input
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
      className="w-[280px] max-w-full"
    />
  );
}
