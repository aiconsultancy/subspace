import { Link } from "@tanstack/react-router";

import { Icon } from "@/components/patterns/Icon.tsx";
import { buttonVariants } from "@/components/ui/button.tsx";

import { channelBackId } from "./channel-focus.ts";
import { readableText } from "./messages/readable-text.ts";

import type { ReactNode } from "react";

export interface ChannelHeadingProps {
  readonly name: string;
  /** As the server has it. */
  readonly topic?: string | null | undefined;
  /** Buttons at the end of the row. */
  readonly children?: ReactNode;
}

/** What is open beside the list; on a phone, with the way back to the list. */
export function ChannelHeading({ name, topic, children }: ChannelHeadingProps) {
  const shownTopic = readableText(topic ?? "");

  return (
    <div className="flex min-h-12 shrink-0 items-center gap-2 px-2 split:px-5">
      <Link
        id={channelBackId}
        to="/channels"
        aria-label="Back to channels"
        className={buttonVariants({
          variant: "ghost",
          size: "icon",
          className: "size-11 text-muted-foreground split:hidden",
        })}
      >
        <Icon name="chevronLeft" />
      </Link>
      <h2 className="min-w-0 truncate text-[15px] font-semibold text-strong">
        {name}
      </h2>
      {shownTopic === "" ? null : (
        <p className="min-w-0 flex-1 truncate text-[13px] text-muted-foreground max-md:hidden">
          {shownTopic}
        </p>
      )}
      <div className="ml-auto flex shrink-0 empty:hidden">{children}</div>
    </div>
  );
}
