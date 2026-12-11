import { cn } from "cn";

export interface TabItem<Id extends string> {
  readonly id: Id;
  readonly label: string;
  /** Shown after the label once known. */
  readonly count?: number | null;
}

export interface ToggleTabsProps<Id extends string> {
  /** The group's accessible name, such as "Which issues". */
  readonly label: string;
  readonly items: readonly TabItem<Id>[];
  readonly current: Id | null;
  readonly onSelect: (id: Id) => void;
}

/**
 * Toggle buttons for a choice of what a list shows, such as its tabs or
 * whose comments; the pressed one is what is shown.
 */
export function ToggleTabs<Id extends string>({
  label,
  items,
  current,
  onSelect,
}: ToggleTabsProps<Id>) {
  return (
    <fieldset
      aria-label={label}
      className="m-0 flex min-w-0 flex-wrap gap-1 border-0 p-0"
    >
      {items.map((item) => {
        const active = item.id === current;

        return (
          <button
            key={item.id}
            type="button"
            aria-pressed={active}
            onClick={() => {
              onSelect(item.id);
            }}
            className={cn(
              "inline-flex h-7 items-center gap-1 rounded-md px-2.5 text-[13px] font-semibold focus-visible:outline-2 focus-visible:outline-solid focus-visible:outline-ring",
              active
                ? "bg-select text-strong ring-1 ring-line ring-inset"
                : "text-muted-foreground hover:bg-hair hover:text-foreground",
            )}
          >
            {item.label}
            {item.count === undefined || item.count === null ? null : (
              <span className="font-normal tabular-nums">{item.count}</span>
            )}
          </button>
        );
      })}
    </fieldset>
  );
}
