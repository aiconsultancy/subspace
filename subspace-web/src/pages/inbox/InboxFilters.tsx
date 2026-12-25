import { ToggleTabs } from "@/components/patterns/ToggleTabs.tsx";
import { Button } from "@/components/ui/button.tsx";

import {
  filterLabels,
  notificationTypes,
  typeLabels,
  unreadCount,
} from "./filters.ts";

import type { InboxSearch } from "./filters.ts";
import type {
  NotificationType,
  UnreadGroups,
} from "@/integrations/notifications/types.ts";

const views = [
  { id: "unread", label: filterLabels.unread },
  { id: "all", label: filterLabels.all },
] as const;

const sources = [
  { id: "all", label: "Everyone" },
  { id: "people", label: filterLabels.people },
  { id: "agents", label: filterLabels.agents },
] as const;

export function InboxFilters({
  search,
  groups,
  count,
  importantCount,
  busy,
  onChange,
  onClear,
  filtered,
}: {
  readonly filtered: boolean;
  readonly onClear: () => void;
  readonly count: number | null;
  readonly importantCount: number | null;
  readonly busy: boolean;
  readonly groups: UnreadGroups | undefined;
  readonly search: InboxSearch;
  readonly onChange: (search: InboxSearch) => void;
}) {
  const selected = search.types ?? [];

  const { from: _source, ...other } = search;

  function toggle(type: NotificationType) {
    const types = notificationTypes.filter(
      (value) => selected.includes(value) !== (value === type),
    );

    onChange({ ...search, types });
  }

  return (
    <fieldset
      aria-label="Inbox filters"
      disabled={busy}
      className="flex min-w-0 flex-col gap-2 rounded-lg border border-line bg-card p-3"
    >
      <div className="flex flex-wrap items-center gap-x-4 gap-y-2">
        <ToggleTabs
          label="Read status"
          current={search.view ?? "unread"}
          items={views.map((item) =>
            item.id === "all" ? item : { ...item, count },
          )}
          onSelect={(view) => {
            const { view: _view, ...rest } = search;
            onChange(view === "all" ? { ...rest, view } : rest);
          }}
        />
        <ToggleTabs
          label="From"
          current={search.from ?? "all"}
          items={sources.map((item) => ({
            ...item,
            count: unreadCount(
              groups,
              item.id === "all" ? other : { ...other, from: item.id },
            ),
          }))}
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
            onChange({ ...search, important: !search.important });
          }}
        >
          {filterLabels.important} {importantCount}
        </Button>
        <Button
          type="button"
          size="sm"
          variant="ghost"
          aria-disabled={!filtered}
          className="aria-disabled:opacity-50"
          onClick={() => {
            if (filtered) onClear();
          }}
        >
          Clear filters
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
            {typeLabels[type]}{" "}
            {unreadCount(groups, { ...search, types: [type] })}
          </Button>
        ))}
      </fieldset>
    </fieldset>
  );
}
