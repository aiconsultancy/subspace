import { Avatar } from "@/components/patterns/Avatar.tsx";
import { Icon } from "@/components/patterns/Icon.tsx";
import { useLiveStatus } from "@/integrations/live/hooks.ts";

import { liveLabels } from "./live-labels.ts";
import { useLiveFailure } from "./use-live-failure.ts";

import type { Ref } from "react";

export interface AccountButtonProps {
  readonly ref: Ref<HTMLButtonElement>;
  readonly name: string;
  /** The panel's element ID. */
  readonly controls: string;
  readonly expanded: boolean;
  readonly onClick: () => void;
}

/**
 * Opens the account menu. While live updates fail, a mark sits over the
 * avatar's corner, and the button's name and tooltip say it in words.
 */
export function AccountButton({
  ref,
  name,
  controls,
  expanded,
  onClick,
}: AccountButtonProps) {
  const status = useLiveStatus();
  const problem = useLiveFailure(status) ? liveLabels[status] : undefined;

  return (
    <button
      ref={ref}
      type="button"
      aria-controls={controls}
      aria-expanded={expanded}
      title={problem}
      onClick={onClick}
      className="flex rounded-[7px] focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-solid focus-visible:outline-ring"
    >
      <Avatar
        name={name}
        decorative
        badge={
          problem === undefined ? undefined : (
            <Icon
              name="alert"
              size={14}
              className="rounded-full bg-warning text-warning-foreground"
            />
          )
        }
      />
      <span className="sr-only">
        Account: {name}
        {problem === undefined ? null : `. ${problem}`}
      </span>
    </button>
  );
}
