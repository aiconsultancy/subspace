import { ToggleTabs } from "@/components/patterns/ToggleTabs.tsx";

import type { CommsFilter, CommsKind } from "./comms-filter.ts";

const kinds: readonly { readonly id: CommsKind; readonly label: string }[] = [
  { id: "all", label: "All" },
  { id: "mention", label: "Mentions" },
  { id: "reply", label: "Replies" },
];

export interface CommsFiltersProps {
  readonly filter: CommsFilter;
  readonly onChange: (filter: CommsFilter) => void;
}

/** What Comms shows: everything or one kind of message, read ones or not. */
export function CommsFilters({ filter, onChange }: CommsFiltersProps) {
  return (
    <div className="flex shrink-0 flex-wrap items-center gap-x-4 gap-y-1 border-b border-line px-4 pt-1 pb-3 max-md:[&_button]:h-11 md:px-5">
      <ToggleTabs
        label="Show"
        items={kinds}
        current={filter.kind}
        onSelect={(kind) => {
          onChange({ ...filter, kind });
        }}
      />
      <label className="flex min-h-7 items-center gap-2 max-md:min-h-11">
        <input
          type="checkbox"
          checked={filter.unreadOnly}
          onChange={({ target }) => {
            onChange({ ...filter, unreadOnly: target.checked });
          }}
          className="size-4 accent-primary focus-visible:outline-2 focus-visible:outline-solid focus-visible:outline-ring"
        />
        Unread only
      </label>
    </div>
  );
}
