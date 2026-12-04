import { Avatar } from "@/components/patterns/Avatar.tsx";
import { DateText } from "@/components/patterns/DateText.tsx";
import { Button } from "@/components/ui/button.tsx";

import { panelClass } from "./styles.ts";

import type { PersonRow } from "@/integrations/admin/types.ts";

export interface AwaitingAccessProps {
  /** People waiting, not counting those dismissed here. */
  readonly people: readonly PersonRow[];
  /** How many waiting people are dismissed on this device. */
  readonly hidden: number;
  readonly onGive: (person: PersonRow) => void;
  readonly onDismiss: (person: PersonRow) => void;
  readonly onShowAgain: () => void;
}

/**
 * People who have signed in but reach no initiative yet, each with "Give
 * access" and "Dismiss" (on this device only).
 */
export function AwaitingAccess({
  people,
  hidden,
  onGive,
  onDismiss,
  onShowAgain,
}: AwaitingAccessProps) {
  return (
    <section
      aria-labelledby="awaiting-h"
      className={`${panelClass} p-4 sm:p-5`}
    >
      <h2
        id="awaiting-h"
        className="mb-2 text-heading font-semibold text-strong"
      >
        Awaiting access{" "}
        <span className="font-normal text-muted-foreground tabular-nums">
          {people.length}
        </span>
      </h2>
      {people.length === 0 ? (
        <p className="text-muted-foreground">Nobody is waiting for access.</p>
      ) : (
        <ul>
          {people.map((person) => (
            <li
              key={person.id}
              className="grid grid-cols-1 items-center gap-3 border-t border-line py-3 first:border-t-0 min-[521px]:grid-cols-[minmax(0,1fr)_auto]"
            >
              <span className="flex min-w-0 items-start gap-2.5">
                <Avatar name={person.displayName} decorative />
                <span className="flex min-w-0 flex-col">
                  <span className="truncate">{person.displayName}</span>
                  <span className="text-xs text-muted-foreground">
                    {person.lastActiveAt === null ||
                    person.lastActiveAt === undefined ? (
                      "Not active yet"
                    ) : (
                      <>
                        Last active{" "}
                        <DateText
                          value={person.lastActiveAt}
                          format="datetime"
                        />
                      </>
                    )}
                  </span>
                </span>
              </span>
              <span className="flex flex-wrap gap-2">
                <Button
                  type="button"
                  size="sm"
                  onClick={() => {
                    onGive(person);
                  }}
                >
                  Give access{" "}
                  <span className="sr-only">to {person.displayName}</span>
                </Button>
                <Button
                  type="button"
                  size="sm"
                  variant="ghost"
                  aria-label={`Dismiss ${person.displayName} on this device`}
                  onClick={() => {
                    onDismiss(person);
                  }}
                >
                  Dismiss
                </Button>
              </span>
            </li>
          ))}
        </ul>
      )}
      {hidden > 0 ? (
        <p className="mt-3 text-xs text-muted-foreground">
          {hidden} dismissed on this device. Dismissing doesn’t change anyone’s
          access.{" "}
          <button
            type="button"
            className="rounded-sm text-link underline hover:text-link-hover focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-solid focus-visible:outline-ring"
            onClick={onShowAgain}
          >
            Show them again
          </button>
        </p>
      ) : null}
    </section>
  );
}
