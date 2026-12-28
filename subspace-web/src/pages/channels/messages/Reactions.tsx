import { cn } from "cn";
import { use } from "react";

import { ContentTabIndexContext } from "@/components/content/content-tab-index.ts";

import { nameList } from "./name-list.ts";
import { isStopSignal, reactionText } from "./reaction-text.ts";
import { nameOf } from "./sender.ts";

import type { Officer } from "@/pages/channels/channels.ts";
import type { ReactionGroup } from "@/lib/irc/reactions.ts";

/** More than these would hide the message. */
const most = 10;

const pillClass =
  "relative inline-flex max-w-40 items-center gap-1.5 rounded-full border px-2 text-xs leading-[22px]";

/** Adds the reader's own reaction to a message, or takes it back. */
export type OnReact = (reaction: string, add: boolean) => void;

export interface ReactionsProps {
  readonly officers: readonly Officer[];
  readonly groups: readonly ReactionGroup[];
  /** Null for someone who may not react. */
  readonly onReact: OnReact | null;
  /** No reaction can be sent just now. */
  readonly isOffline: boolean;
}

/** The reactions on a message. Pressing one adds the reader's, or takes it back. */
export function Reactions({
  officers,
  groups,
  onReact,
  isOffline,
}: ReactionsProps) {
  const tabIndex = use(ContentTabIndexContext);
  const shown = groups.filter(({ reaction }) => reactionText(reaction) !== "");

  if (shown.length === 0) return null;

  return (
    <div className="mt-1 flex flex-wrap items-center gap-1 max-md:my-2.5">
      {shown.slice(0, most).map(({ reaction, nicks, own }) => {
        const text = reactionText(reaction);

        const people = nameList(nicks.map((nick) => nameOf(officers, nick)));

        const content = (
          <>
            <span aria-hidden="true" className="truncate">
              {text}
            </span>
            <span aria-hidden="true">{nicks.length}</span>
            <span className="sr-only">{`${text} from ${people}`}</span>
          </>
        );

        // Joining in with someone's stop signal would send a second one.
        if (onReact === null || (isStopSignal(reaction) && !own))
          return (
            <span
              key={reaction}
              title={people}
              className={cn(pillClass, "border-line")}
            >
              {content}
            </span>
          );

        return (
          <button
            key={reaction}
            type="button"
            aria-pressed={own}
            aria-disabled={isOffline}
            title={people}
            tabIndex={tabIndex}
            onClick={({ currentTarget }) => {
              if (isOffline) return;

              // The last one goes away, and must not take the focus with it.
              if (own && nicks.length === 1)
                currentTarget.closest("article")?.focus();

              onReact(reaction, !own);
            }}
            className={cn(
              pillClass,
              "hover:border-input aria-disabled:opacity-50 focus-visible:outline-2 focus-visible:outline-offset-1 focus-visible:outline-solid focus-visible:outline-ring max-md:after:absolute max-md:after:inset-x-0 max-md:after:-inset-y-2.5",
              own ? "border-primary bg-primary/10" : "border-line",
            )}
          >
            {content}
          </button>
        );
      })}
      {shown.length > most ? (
        <span className="px-1 text-xs text-muted-foreground">
          +{shown.length - most}
          <span className="sr-only"> more reactions</span>
        </span>
      ) : null}
    </div>
  );
}
