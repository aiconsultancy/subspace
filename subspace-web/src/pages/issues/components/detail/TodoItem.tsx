import { cn } from "cn";

import { Button } from "@/components/ui/button.tsx";
import { checkboxClass } from "@/pages/issues/components/fields.ts";

import type { IssueTodo } from "@/integrations/issues/types.ts";

export interface TodoItemProps {
  readonly todo: IssueTodo;
  readonly position: number;
  readonly hidden: boolean;
  readonly canEdit: boolean;
  readonly editDisabled: boolean;
  readonly onEdit: (trigger: HTMLButtonElement) => void;
  /** What the box shows: the saved state, or the one being saved. */
  readonly done: boolean;
  readonly disabled: boolean;
  readonly onChange: (done: boolean) => void;
}

/** One to-do: a checkbox labelled with its text; done items struck through. */
export function TodoItem({
  todo,
  position,
  hidden,
  canEdit,
  editDisabled,
  done,
  disabled,
  onChange,
  onEdit,
}: TodoItemProps) {
  return (
    <div
      hidden={hidden}
      className={cn(!hidden && "flex min-w-0 items-start gap-2")}
    >
      <label className="flex min-w-0 flex-1 items-start gap-2 text-sm">
        <input
          type="checkbox"
          checked={done}
          disabled={disabled}
          onChange={(event) => {
            onChange(event.target.checked);
          }}
          className={cn(checkboxClass, "mt-0.5 shrink-0")}
        />
        <span
          className={cn(
            "min-w-0 wrap-anywhere",
            done && "text-muted-foreground line-through",
          )}
        >
          {todo.text}
        </span>
      </label>
      {canEdit ? (
        <Button
          type="button"
          size="xs"
          variant="ghost"
          className="shrink-0"
          aria-label={`Edit to-do ${String(position)}`}
          disabled={disabled || editDisabled}
          onClick={(event) => {
            onEdit(event.currentTarget);
          }}
        >
          Edit
        </Button>
      ) : null}
    </div>
  );
}
