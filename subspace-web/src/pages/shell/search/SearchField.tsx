import { Dialog } from "radix-ui";

import { Button } from "@/components/ui/button.tsx";
import { Input } from "@/components/ui/input.tsx";

import type { KeyboardEvent } from "react";

interface SearchFieldProps {
  readonly text: string;
  readonly listId: string;
  readonly active: number | null;
  readonly onText: (text: string) => void;
  readonly onKeyDown: (event: KeyboardEvent<HTMLInputElement>) => void;
}

export function SearchField({
  text,
  listId,
  active,
  onText,
  onKeyDown,
}: SearchFieldProps) {
  return (
    <div className="flex items-center gap-2 border-b border-line p-3">
      <Input
        type="text"
        maxLength={200}
        // oxlint-disable-next-line jsx-a11y/prefer-tag-over-role -- The input controls a grouped listbox.
        role="combobox"
        aria-label="Search issues, decisions, documents and projects"
        aria-autocomplete="list"
        aria-controls={listId}
        aria-expanded
        aria-activedescendant={
          active === null ? undefined : `${listId}-${String(active)}`
        }
        placeholder="Search or open a key…"
        value={text}
        onChange={(event) => {
          onText(event.target.value);
        }}
        onKeyDown={onKeyDown}
      />
      <Dialog.Close asChild>
        <Button
          variant="ghost"
          size="sm"
          aria-label="Close search"
          aria-keyshortcuts="Escape"
        >
          Close
        </Button>
      </Dialog.Close>
    </div>
  );
}
