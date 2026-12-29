import { CheckIcon, ChevronDownIcon } from "lucide-react";
import { DropdownMenu } from "radix-ui";
import { useId } from "react";

import { Button } from "@/components/ui/button.tsx";

import type { Option } from "./FilterSelect.tsx";

interface PeopleFilterProps {
  readonly label: string;
  readonly options: readonly Option[];
  readonly selected: readonly string[];
  readonly onChange: (selected: readonly string[] | undefined) => void;
}

/** Toggle any number of people without closing the filter menu. */
export function PeopleFilter({
  label,
  options,
  selected,
  onChange,
}: PeopleFilterProps) {
  const id = useId();

  const summary =
    selected.length > 1
      ? `${selected.length} selected`
      : (options.find(({ value }) => value === selected[0])?.label ?? "Anyone");

  const itemClass =
    "flex cursor-default items-center gap-2 rounded-sm px-2 py-1.5 outline-none data-[highlighted]:bg-select";

  return (
    <DropdownMenu.Root modal={false}>
      <div className="flex flex-col gap-1">
        <span id={id} className="text-xs font-semibold text-muted-foreground">
          {label}
        </span>
        <DropdownMenu.Trigger asChild>
          <Button
            variant="outline"
            size="sm"
            aria-labelledby={`${id} ${id}-summary`}
            className="max-w-60 justify-between font-normal focus-visible:outline-2 focus-visible:outline-solid focus-visible:outline-ring"
          >
            <span id={`${id}-summary`} className="truncate">
              {summary}
            </span>
            <ChevronDownIcon aria-hidden="true" />
          </Button>
        </DropdownMenu.Trigger>
      </div>
      <DropdownMenu.Content
        align="start"
        sideOffset={4}
        collisionPadding={8}
        style={{
          maxHeight: "var(--radix-dropdown-menu-content-available-height)",
          minWidth: "var(--radix-dropdown-menu-trigger-width)",
        }}
        className="z-50 max-w-60 overflow-y-auto rounded-md border border-line bg-popover p-1 text-[13px] text-popover-foreground shadow-lg"
      >
        {selected.length > 0 ? (
          <DropdownMenu.Item
            className={itemClass}
            onSelect={() => {
              onChange(undefined);
            }}
          >
            Clear selection
          </DropdownMenu.Item>
        ) : null}
        {options.map(({ value, label: name }) => (
          <DropdownMenu.CheckboxItem
            key={value}
            className={itemClass}
            checked={selected.includes(value)}
            onSelect={(event) => {
              event.preventDefault();
            }}
            onCheckedChange={(checked) => {
              const next = checked
                ? [...selected, value]
                : selected.filter((item) => item !== value);

              onChange(next.length > 0 ? next : undefined);
            }}
          >
            <span aria-hidden="true" className="size-4 shrink-0">
              <DropdownMenu.ItemIndicator>
                <CheckIcon className="size-4" />
              </DropdownMenu.ItemIndicator>
            </span>
            <span className="wrap-anywhere">{name}</span>
          </DropdownMenu.CheckboxItem>
        ))}
      </DropdownMenu.Content>
    </DropdownMenu.Root>
  );
}
