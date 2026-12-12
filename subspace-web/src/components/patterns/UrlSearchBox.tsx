import { useLayoutEffect } from "react";

import { Input } from "@/components/ui/input.tsx";

import type { SearchDraft } from "./use-search-draft.ts";

interface UrlSearchBoxProps {
  readonly label: string;
  readonly placeholder?: string;
  readonly search: SearchDraft;
  readonly maxLength?: number;
  readonly className?: string;
}

/** Controlled search, applied after typing or immediately on Enter. */
export function UrlSearchBox({
  label,
  placeholder = label,
  search,
  maxLength,
  className,
}: UrlSearchBoxProps) {
  const { cancel } = search;

  useLayoutEffect(() => cancel, [cancel]);

  return (
    <Input
      type="search"
      aria-label={label}
      placeholder={placeholder}
      className={className}
      maxLength={maxLength}
      value={search.text}
      onChange={(event) => {
        search.edit(event.target.value);
      }}
      onKeyDown={(event) => {
        if (event.key !== "Enter") return;

        event.preventDefault();
        search.submit();
      }}
    />
  );
}
