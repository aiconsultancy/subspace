import { DropdownMenu } from "radix-ui";

import type { ReactNode } from "react";

export interface ActionsMenuItemProps {
  readonly disabled?: boolean;
  readonly onSelect: () => void;
  readonly children: ReactNode;
}

/** One action in an `ActionsMenu`. */
export function ActionsMenuItem({
  disabled = false,
  onSelect,
  children,
}: ActionsMenuItemProps) {
  return (
    <DropdownMenu.Item
      disabled={disabled}
      onSelect={onSelect}
      className="flex items-center gap-2 rounded-sm px-2 py-1.5 outline-none hover:bg-select data-[disabled]:text-muted-foreground data-[highlighted]:bg-select"
    >
      {children}
    </DropdownMenu.Item>
  );
}
