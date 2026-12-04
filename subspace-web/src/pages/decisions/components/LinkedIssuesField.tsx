import { Input } from "@/components/ui/input.tsx";
import { Label } from "@/components/ui/label.tsx";
import { describedBy } from "@/components/patterns/field-aria.ts";
import { useId, useState } from "react";

import { useIssueLookup } from "@/integrations/issues/queries.ts";
import { Button } from "@/components/ui/button.tsx";
import { Icon } from "@/components/patterns/Icon.tsx";
import { referenceProblem } from "@/pages/decisions/lifecycle.ts";

import { FieldError } from "@/components/patterns/FieldError.tsx";

import type { LinkedIssue } from "@/integrations/decisions/types.ts";

export interface LinkedIssuesFieldProps {
  readonly issues: readonly LinkedIssue[];
  readonly onChange: (issues: readonly LinkedIssue[]) => void;
  /** An error from the server for the links. */
  readonly error: string | undefined;
  readonly disabled: boolean;
}

/**
 * Issues to link: type a key and press Add (or Enter); the key is looked
 * up and shown as a chip that can be removed.
 */
export function LinkedIssuesField({
  issues,
  onChange,
  error,
  disabled,
}: LinkedIssuesFieldProps) {
  const id = useId();
  const [key, setKey] = useState("");
  const [problem, setProblem] = useState<string | null>(null);
  const lookup = useIssueLookup();
  const message = problem ?? error;

  const add = async () => {
    const wanted = key.trim().toUpperCase();

    if (wanted === "" || lookup.isPending) return;

    if (issues.some((issue) => issue.identifier.toUpperCase() === wanted)) {
      setKey("");

      return;
    }

    setProblem(null);

    try {
      const issue = await lookup.lookUp(wanted);

      onChange([
        ...issues,
        { id: issue.id, identifier: issue.identifier, title: issue.title },
      ]);
      setKey("");
    } catch (error_) {
      setProblem(referenceProblem(wanted, error_, "issue"));
    }
  };

  return (
    <div className="flex flex-col gap-1.5">
      <Label htmlFor="log-issue">Linked issues</Label>
      <div className="flex gap-2">
        <Input
          id="log-issue"
          placeholder="For example PLAT-12"
          autoComplete="off"
          value={key}
          disabled={disabled}
          aria-invalid={message === undefined ? undefined : true}
          aria-describedby={describedBy(
            `${id}-help`,
            message !== undefined && `${id}-error`,
          )}
          onChange={(event) => {
            setKey(event.target.value);
            setProblem(null);
          }}
          onKeyDown={(event) => {
            if (event.key === "Enter") {
              event.preventDefault();
              void add();
            }
          }}
        />
        <Button
          type="button"
          size="sm"
          variant="outline"
          disabled={disabled || lookup.isPending}
          onClick={() => {
            void add();
          }}
        >
          Add
        </Button>
      </div>
      <p id={`${id}-help`} className="text-xs text-muted-foreground">
        Add each issue key, then press Add.
      </p>
      {message === undefined ? null : (
        <FieldError id={`${id}-error`}>{message}</FieldError>
      )}
      {issues.length > 0 ? (
        <ul aria-label="Linked issues" className="flex flex-wrap gap-1.5">
          {issues.map((issue) => (
            <li
              key={issue.id}
              className="flex max-w-full items-center gap-1.5 rounded-md border border-line py-0.5 pr-0.5 pl-2 text-xs"
            >
              <strong className="font-semibold text-strong">
                {issue.identifier}
              </strong>
              <span className="max-w-60 truncate text-muted-foreground">
                {issue.title}
              </span>
              <Button
                type="button"
                variant="ghost"
                size="icon-xs"
                aria-label={`Remove ${issue.identifier}`}
                disabled={disabled}
                onClick={() => {
                  onChange(issues.filter((item) => item.id !== issue.id));
                }}
              >
                <Icon name="close" size={12} />
              </Button>
            </li>
          ))}
        </ul>
      ) : null}
    </div>
  );
}
