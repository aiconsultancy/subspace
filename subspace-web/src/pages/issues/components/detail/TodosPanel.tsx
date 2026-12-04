import { useState } from "react";

import { useToggleTodo } from "@/integrations/issues/mutations.ts";
import { toApiError } from "@/lib/api/errors.ts";
import { writeErrorSentence } from "@/pages/issues/messages.ts";

import { Panel } from "@/components/patterns/Panel.tsx";
import { TodoItem } from "./TodoItem.tsx";

import type { IssueDetail, IssueTodo } from "@/integrations/issues/types.ts";

export interface TodosPanelProps {
  readonly issue: IssueDetail;
  readonly canEdit: boolean;
}

const conflictText =
  "Someone else changed this to-do. The list has been reloaded; try again.";

/** The issue's to-dos; contributors tick them, and a failure reverts the box. */
export function TodosPanel({ issue, canEdit }: TodosPanelProps) {
  const toggle = useToggleTodo(issue.identifier);
  const [saving, setSaving] = useState<ReadonlyMap<string, boolean>>(new Map());
  const [error, setError] = useState<string | null>(null);
  const { todos } = issue;

  if (todos.length === 0) return null;

  const change = async (todo: IssueTodo, done: boolean) => {
    setError(null);
    setSaving((previous) => new Map(previous).set(todo.id, done));

    try {
      await toggle.mutateAsync({ todo, done });
    } catch (error_) {
      const problem = toApiError(error_);

      setError(
        problem.kind === "versionConflict"
          ? conflictText
          : writeErrorSentence(problem),
      );
    }

    setSaving((previous) => {
      const next = new Map(previous);

      next.delete(todo.id);

      return next;
    });
  };

  const done = todos.filter((todo) => todo.done).length;

  return (
    <Panel
      title="To-dos"
      count={`${String(done)} of ${String(todos.length)} done`}
    >
      <ul className="flex flex-col gap-2">
        {todos.map((todo) => (
          <TodoItem
            key={todo.id}
            todo={todo}
            done={saving.get(todo.id) ?? todo.done}
            disabled={!canEdit || saving.has(todo.id)}
            onChange={(next) => {
              void change(todo, next);
            }}
          />
        ))}
      </ul>
      {error === null ? null : (
        <p role="alert" className="text-[13px] text-danger">
          {error}
        </p>
      )}
    </Panel>
  );
}
