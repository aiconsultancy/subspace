import { cn } from "cn";

import { ContentTabIndexContext } from "@/components/content/content-tab-index.ts";

import type { ReactNode } from "react";

export interface MessageArticleProps {
  /** Who wrote the message. */
  readonly from: string;
  readonly continues: boolean;
  readonly inThread: boolean;
  /** The message's own, which the links and buttons in it share. */
  readonly tabIndex: -1 | 0;
  readonly children: ReactNode;
}

/** The place of a message in its list, which the keyboard goes to. */
export function MessageArticle({
  from,
  continues,
  inThread,
  tabIndex,
  children,
}: MessageArticleProps) {
  return (
    <ContentTabIndexContext value={tabIndex}>
      <article
        aria-label={`Message from ${from}`}
        // oxlint-disable-next-line jsx-a11y/no-noninteractive-tabindex -- The arrow keys go from message to message.
        tabIndex={tabIndex}
        className={cn(
          "group/message relative flex gap-2.5 rounded-md px-2 hover:bg-foreground/4 focus:bg-foreground/4 focus-visible:outline-2 focus-visible:-outline-offset-2 focus-visible:outline-solid focus-visible:outline-ring",
          continues ? "py-0.5" : "py-[7px]",
          // In line with the headings of its panel.
          inThread && "-mx-2",
        )}
      >
        {children}
      </article>
    </ContentTabIndexContext>
  );
}
