import { useEffect, useEffectEvent, useRef, useState } from "react";

import { Input } from "@/components/ui/input.tsx";

const searchDelayMs = 300;

interface UrlSearchBoxProps {
  readonly label: string;
  readonly value: string;
  readonly onSearch: (text: string) => void;
  readonly maxLength?: number;
  readonly className?: string;
}

/** Search tied to the address, applied after typing or immediately on Enter. */
export function UrlSearchBox({
  label,
  value,
  onSearch,
  maxLength,
  className,
}: UrlSearchBoxProps) {
  const [text, setText] = useState(value);
  const [previous, setPrevious] = useState(value);
  const pendingSearch = useRef<ReturnType<typeof setTimeout>>(undefined);

  if (value !== previous) {
    setPrevious(value);
    setText(value);
  }

  const search = text.trim();

  const applyLater = useEffectEvent(() => {
    onSearch(search);
  });

  useEffect(() => {
    if (search === value) return;

    const timer = setTimeout(() => {
      applyLater();
    }, searchDelayMs);

    pendingSearch.current = timer;

    return () => {
      clearTimeout(timer);
    };
  }, [search, value]);

  return (
    <Input
      type="search"
      aria-label={label}
      placeholder={label}
      className={className}
      maxLength={maxLength}
      value={text}
      onChange={(event) => {
        setText(event.target.value);
      }}
      onKeyDown={(event) => {
        if (event.key !== "Enter") return;

        event.preventDefault();
        clearTimeout(pendingSearch.current);

        if (search !== value) onSearch(search);
      }}
    />
  );
}
