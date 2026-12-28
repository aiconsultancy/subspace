import { Link } from "@tanstack/react-router";
import { cn } from "cn";

import { Icon } from "@/components/patterns/Icon.tsx";
import { buttonVariants } from "@/components/ui/button.tsx";

import { withoutDetails } from "./details-search.ts";

export interface DetailsHeaderProps {
  readonly shown: "people" | "thread";
  /** Whether there is a thread to go back to. */
  readonly hasThread: boolean;
}

const labels = { thread: "Thread", people: "People" } as const;

/** The panel's views, and the way out of it. */
export function DetailsHeader({ shown, hasThread }: DetailsHeaderProps) {
  const views = hasThread
    ? (["thread", "people"] as const)
    : (["people"] as const);

  return (
    <div className="flex min-h-12 shrink-0 items-center gap-4 border-b border-line pr-2 pl-4">
      <nav aria-label="Detail views" className="-mb-px flex flex-1 gap-4">
        {views.map((details) => (
          <Link
            key={details}
            to="."
            search={(previous) => ({ ...previous, details })}
            aria-current={details === shown ? "page" : undefined}
            className={cn(
              "inline-flex h-12 items-center border-b-2 focus-visible:outline-2 focus-visible:-outline-offset-2 focus-visible:outline-solid focus-visible:outline-ring",
              details === shown
                ? "border-primary font-semibold text-strong"
                : "border-transparent text-muted-foreground hover:text-foreground",
            )}
          >
            {labels[details]}
          </Link>
        ))}
      </nav>
      <Link
        to="."
        search={withoutDetails}
        aria-label="Close details"
        className={buttonVariants({
          variant: "ghost",
          size: "icon",
          className: "text-muted-foreground max-md:size-11",
        })}
      >
        <Icon name="close" />
      </Link>
    </div>
  );
}
