import { Button } from "@/components/ui/button.tsx";
import { StateIcon } from "@/components/patterns/StateIcon.tsx";
import { stateTypeLabel } from "@/lib/format/statuses.ts";

import type { WorkflowState } from "@/integrations/issues/types.ts";

export function WorkflowList({
  states,
  busy,
  visible,
  open,
}: {
  readonly states: readonly WorkflowState[];
  readonly busy: boolean;
  readonly visible: boolean;
  readonly open: (state?: WorkflowState, remove?: boolean) => void;
}) {
  return (
    <>
      <ul className="divide-y divide-line text-sm">
        {states.map((state) => (
          <li
            key={state.id}
            className="flex flex-wrap items-center gap-2 py-1.5"
          >
            <StateIcon type={state.type} />
            <span className="min-w-0 flex-1 break-words font-medium">
              {state.name}
            </span>
            {state.isDefault ? (
              <span className="rounded bg-muted px-2 py-1 text-xs">
                Default
              </span>
            ) : null}
            <span className="w-24 text-xs text-muted-foreground">
              {state.type === "started"
                ? "Started"
                : stateTypeLabel(state.type)}
            </span>
            {visible ? (
              <div className="flex w-28 justify-end">
                {!state.isDefault &&
                states.some(
                  (other) => other.type === state.type && other.id !== state.id,
                ) ? (
                  <Button
                    size="xs"
                    variant="ghost"
                    aria-label={`Remove ${state.name}`}
                    disabled={busy}
                    onClick={() => {
                      open(state, true);
                    }}
                  >
                    Remove
                  </Button>
                ) : null}
                <Button
                  size="xs"
                  variant="ghost"
                  aria-label={`Edit ${state.name}`}
                  disabled={busy}
                  onClick={() => {
                    open(state);
                  }}
                >
                  Edit
                </Button>
              </div>
            ) : null}
          </li>
        ))}
      </ul>
      {visible ? (
        <Button
          size="sm"
          className="self-start"
          variant="outline"
          disabled={busy || states.length >= 50}
          onClick={() => {
            open();
          }}
        >
          Add state
        </Button>
      ) : null}
    </>
  );
}
