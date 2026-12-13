import { useLayoutEffect, useRef, useState } from "react";

import { useUpdateTodo } from "@/integrations/issues/mutations.ts";
import { toApiError } from "@/lib/api/errors.ts";
import { writeProblem } from "@/lib/api/messages.ts";

import { Panel } from "@/components/patterns/Panel.tsx";
import { TodoEditor } from "./TodoEditor.tsx";
import { TodoItem } from "./TodoItem.tsx";

import type { IssueDetail, IssueTodo } from "@/integrations/issues/types.ts";

export interface TodosPanelProps {
  readonly issue: IssueDetail;
  readonly issueKey: string;
  readonly canEdit: boolean;
}

const conflictText =
  "Someone else changed this to-do. Try again when the list refreshes.";

/** Checklist items, with one inline editor and optimistic checkboxes. */
export function TodosPanel({ issue, issueKey, canEdit }: TodosPanelProps) {
  const toggle = useUpdateTodo(issue.identifier, issueKey);
  const [editing, setEditing] = useState<IssueTodo | null>(null);

  const trigger = useRef<{
    button: HTMLButtonElement;
    main: HTMLElement | null;
  }>(null);

  const list = useRef<HTMLUListElement>(null);
  const [saving, setSaving] = useState<ReadonlyMap<string, boolean>>(new Map());
  const [error, setError] = useState<string | null>(null);

  const { todos } = issue;

  const current = todos.find((todo) => todo.id === editing?.id);

  const rows =
    editing !== null && current === undefined ? [...todos, editing] : todos;

  useLayoutEffect(() => {
    if (editing !== null || trigger.current === null) return;

    const { button, main } = trigger.current;

    if (button.isConnected && !button.disabled) button.focus();
    else (list.current ?? main)?.focus({ preventScroll: true });

    trigger.current = null;
  }, [editing]);

  if (rows.length === 0) return null;

  const change = async (todo: IssueTodo, done: boolean) => {
    setError(null);
    setSaving((previous) => new Map(previous).set(todo.id, done));

    try {
      await toggle.mutateAsync({ todo, change: { done } });
    } catch (error_) {
      const problem = toApiError(error_);

      setError(
        problem.kind === "versionConflict"
          ? conflictText
          : writeProblem(problem, "issue"),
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
      <ul ref={list} tabIndex={-1} className="flex flex-col gap-2">
        {rows.map((todo, index) => (
          <li key={todo.id} className="min-w-0">
            <TodoItem
              todo={todo}
              position={index + 1}
              hidden={editing?.id === todo.id}
              done={saving.get(todo.id) ?? todo.done}
              disabled={!canEdit || saving.has(todo.id)}
              editDisabled={editing !== null}
              canEdit={canEdit}
              onChange={(next) => {
                void change(todo, next);
              }}
              onEdit={(button) => {
                trigger.current = { button, main: button.closest("main") };
                setError(null);
                setEditing(todo);
              }}
            />
            {editing?.id === todo.id ? (
              <TodoEditor
                identifier={issue.identifier}
                issueKey={issueKey}
                original={editing}
                current={canEdit ? current : undefined}
                onClose={() => {
                  setEditing(null);
                }}
              />
            ) : null}
          </li>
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
