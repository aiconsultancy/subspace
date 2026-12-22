import { ToggleTabs } from "@/components/patterns/ToggleTabs.tsx";
import { Button } from "@/components/ui/button.tsx";

import { notificationTypes, typeLabels } from "./filters.ts";

import type { InboxSearch } from "./filters.ts";
import type { NotificationType } from "@/integrations/notifications/types.ts";

const views = [
  { id: "unread", label: "Unread" },
  { id: "all", label: "All" },
] as const;

const sources = [
  { id: "all", label: "Everyone" },
  { id: "people", label: "People" },
  { id: "agents", label: "Agents" },
] as const;

export function InboxFilters({
  search,
  onChange,
}: {
  readonly search: InboxSearch;
  readonly onChange: (search: InboxSearch) => void;
}) {
  const selected = search.types ?? [];

  function toggle(type: NotificationType) {
    const types = notificationTypes.filter(
      (value) => selected.includes(value) !== (value === type),
    );

    onChange({ ...search, types });
  }

  return (
    <div className="flex flex-col gap-2 rounded-lg border border-line bg-card p-3">
      <div className="flex flex-wrap items-center gap-x-4 gap-y-2">
        <ToggleTabs
          label="Read status"
          current={search.view ?? "unread"}
          items={views}
          onSelect={(view) => {
            const { view: _view, ...rest } = search;
            onChange(view === "all" ? { ...rest, view } : rest);
          }}
        />
        <ToggleTabs
          label="From"
          current={search.from ?? "all"}
          items={sources}
          onSelect={(from) => {
            const { from: _from, ...rest } = search;
            onChange(from === "all" ? rest : { ...rest, from });
          }}
        />
        <Button
          type="button"
          size="sm"
          variant={search.important ? "secondary" : "outline"}
          aria-pressed={search.important === true}
          onClick={() => {
            const { important: _important, ...rest } = search;
            onChange(search.important ? rest : { ...rest, important: true });
          }}
        >
          Important
        </Button>
      </div>
      <fieldset
        aria-label="Notification types"
        className="flex min-w-0 flex-wrap gap-1.5"
      >
        {notificationTypes.map((type) => (
          <Button
            key={type}
            type="button"
            size="xs"
            variant={selected.includes(type) ? "secondary" : "outline"}
            aria-pressed={selected.includes(type)}
            onClick={() => {
              toggle(type);
            }}
          >
            {typeLabels[type]}
          </Button>
        ))}
      </fieldset>
    </div>
  );
}
