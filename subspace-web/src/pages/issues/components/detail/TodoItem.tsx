import { cn } from "cn";

import { checkboxClass } from "@/pages/issues/components/fields.ts";

import type { IssueTodo } from "@/integrations/issues/types.ts";

export interface TodoItemProps {
  readonly todo: IssueTodo;
  /** What the box shows: the saved state, or the one being saved. */
  readonly done: boolean;
  readonly disabled: boolean;
  readonly onChange: (done: boolean) => void;
}

/** One to-do: a checkbox labelled with its text; done items struck through. */
export function TodoItem({ todo, done, disabled, onChange }: TodoItemProps) {
  return (
    <li>
      <label className="flex items-start gap-2 text-sm">
        <input
          type="checkbox"
          checked={done}
          disabled={disabled}
          onChange={(event) => {
            onChange(event.target.checked);
          }}
          className={cn(checkboxClass, "mt-0.5")}
        />
        <span className={cn(done && "text-muted-foreground line-through")}>
          {todo.text}
        </span>
      </label>
    </li>
  );
}
