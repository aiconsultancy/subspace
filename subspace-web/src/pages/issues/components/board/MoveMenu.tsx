import { DropdownMenu } from "radix-ui";
import { useRef, useState } from "react";

import { ActionsMenu } from "@/components/patterns/ActionsMenu.tsx";
import { ActionsMenuItem } from "@/components/patterns/ActionsMenuItem.tsx";
import { StateIcon } from "@/components/patterns/StateIcon.tsx";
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
    <ActionsMenu
      id={issue.id}
      label={`Move ${issue.identifier} to…`}
      container={container}
      busy={busy}
      onOpenChange={setOpen}
      onCloseAutoFocus={(event) => {
        // The board focuses the card where it lands.
        if (picked.current) event.preventDefault();

        picked.current = false;
      }}
    >
      <DropdownMenu.Label className="px-2 py-1.5 text-xs font-semibold text-muted-foreground">
        Move to
      </DropdownMenu.Label>
      {targets.map((state) => (
        <ActionsMenuItem
          key={state.id}
          onSelect={() => {
            picked.current = true;
            onMove(state);
          }}
        >
          <span aria-hidden="true" className="flex">
            <StateIcon type={state.type} name={state.name} />
          </span>
          {state.name}
        </ActionsMenuItem>
      ))}
    </ActionsMenu>
  );
}
