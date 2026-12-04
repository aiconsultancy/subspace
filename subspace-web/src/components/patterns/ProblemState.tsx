import { cn } from "cn";
import { use } from "react";

import { ServicesContext } from "@/app/services-context.ts";
import { Button } from "@/components/ui/button.tsx";
import {
  canRetry,
  problemHeading,
  problemMessage,
  showsReference,
} from "@/lib/api/messages.ts";

import { Icon } from "./Icon.tsx";

import type { ReactNode } from "react";
import type { ApiError } from "@/lib/api/errors.ts";

export interface ProblemStateProps {
  readonly error: ApiError;
  /** What failed, in lower case: "issue", "project", "page", "account"… */
  readonly what: string;
  /** Shown as "Try again" for errors worth retrying. */
  readonly onRetry?: () => void;
  /** Extra buttons after the standard ones. */
  readonly actions?: ReactNode;
  /** The heading level (default 2). */
  readonly level?: 2 | 3;
  readonly className?: string;
}

/**
 * A failed load: a heading and message chosen by the error's kind, the
 * reference to quote for server faults, and the actions that can help.
 * Use it only when there is nothing to show; a failed refresh of a loaded
 * view keeps its data and shows a quiet notice instead.
 */
export function ProblemState({
  error,
  what,
  onRetry,
  actions,
  level = 2,
  className,
}: ProblemStateProps) {
  const Heading = level === 2 ? "h2" : "h3";
  const locked = error.kind === "notFound" || error.kind === "forbidden";
  // "Sign in again" ends the session the API refused: the app then shows
  // its sign-in page and comes back here afterwards.
  const services = use(ServicesContext);
  const signIn = error.kind === "unauthorised" && services !== null;
  const retry = !signIn && canRetry(error) && onRetry !== undefined;

  return (
    <div
      role="alert"
      className={cn(
        "flex items-start gap-4 rounded-lg border border-line bg-background p-4 sm:p-6",
        className,
      )}
    >
      <Icon
        name={locked ? "lock" : "alert"}
        size={28}
        className="shrink-0 text-muted-foreground"
      />
      <div className="flex min-w-0 flex-col gap-1">
        <Heading className="text-heading font-semibold text-strong">
          {problemHeading(error, what)}
        </Heading>
        <p className="max-w-[60ch] text-muted-foreground">
          {problemMessage(error, what)}
        </p>
        {showsReference(error) ? (
          <p className="text-xs text-muted-foreground">
            Reference: <code>{error.correlationId}</code>
          </p>
        ) : null}
        {signIn || retry || actions !== undefined ? (
          <div className="mt-3 flex flex-wrap gap-2">
            {signIn ? (
              <Button
                size="sm"
                onClick={() => {
                  services.auth.noteUnauthorised();
                }}
              >
                Sign in again
              </Button>
            ) : null}
            {retry ? (
              <Button size="sm" variant="outline" onClick={onRetry}>
                Try again
              </Button>
            ) : null}
            {actions}
          </div>
        ) : null}
      </div>
    </div>
  );
}
