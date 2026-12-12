import { EllipsisIcon } from "lucide-react";
import { DropdownMenu } from "radix-ui";
import { useRef, useState } from "react";

import { StateIcon } from "@/components/patterns/StateIcon.tsx";
import { Button } from "@/components/ui/button.tsx";
import { usePreviewHold } from "@/pages/issues/components/preview/use-preview-hold.ts";

import type {
  IssueSummary,
  StateSummary,
} from "@/integrations/issues/types.ts";

export interface MoveMenuProps {
  readonly issue: IssueSummary;
  /** The states the issue may move to, in the workflow's order. */
  readonly targets: readonly StateSummary[];
  /** Its last move has not settled: the menu does not open. */
  readonly busy: boolean;
  /** Where the menu renders: inside the page's landmarks. */
  readonly container: Element | null;
  readonly onMove: (state: StateSummary) => void;
}

/**
 * A card's Move to… menu: the keyboard and screen-reader way to change an
 * issue's state, equal to dragging the card to another column. Arrow keys
 * move through the states and Enter picks one. After a pick the board
 * places focus, as the card moves to another column. No issue preview
 * opens while it is open.
 */
export function MoveMenu({
  issue,
  targets,
  busy,
  container,
  onMove,
}: MoveMenuProps) {
  const [open, setOpen] = useState(false);
  const picked = useRef(false);

  usePreviewHold(open);

  return (
    <DropdownMenu.Root
      modal={false}
      open={open}
      onOpenChange={(next) => {
        if (!next || !busy) setOpen(next);
      }}
    >
      <DropdownMenu.Trigger asChild>
        <Button
          variant="ghost"
          size="icon-sm"
          aria-label={`Move ${issue.identifier} to…`}
          aria-disabled={busy || undefined}
          data-move-for={issue.id}
          className="relative z-10 text-muted-foreground hover:text-foreground focus-visible:outline-2 focus-visible:outline-solid focus-visible:outline-ring pointer-coarse:size-10"
        >
          <EllipsisIcon aria-hidden="true" />
        </Button>
      </DropdownMenu.Trigger>
      <DropdownMenu.Portal container={container}>
        <DropdownMenu.Content
          align="end"
          sideOffset={4}
          collisionPadding={8}
          onCloseAutoFocus={(event) => {
            // The board focuses the card where it lands.
            if (picked.current) event.preventDefault();

            picked.current = false;
          }}
          className="z-50 min-w-[8rem] rounded-md border border-line bg-popover p-1 text-[13px] text-popover-foreground shadow-lg"
        >
          <DropdownMenu.Label className="px-2 py-1.5 text-xs font-semibold text-muted-foreground">
            Move to
          </DropdownMenu.Label>
          {targets.map((state) => (
            <DropdownMenu.Item
              key={state.id}
              onSelect={() => {
                picked.current = true;
                onMove(state);
              }}
              className="flex items-center gap-2 rounded-sm px-2 py-1.5 outline-none hover:bg-select data-[highlighted]:bg-select"
            >
              <span aria-hidden="true" className="flex">
                <StateIcon type={state.type} name={state.name} />
              </span>
              {state.name}
            </DropdownMenu.Item>
          ))}
        </DropdownMenu.Content>
      </DropdownMenu.Portal>
    </DropdownMenu.Root>
  );
}
