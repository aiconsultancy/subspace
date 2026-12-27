import { ListNotice } from "./ListNotice.tsx";
import { readableText } from "./readable-text.ts";

import type { ChannelView } from "@/lib/irc/channel-log.ts";

export interface ListNoticesProps {
  readonly view: ChannelView;
  /** Without messages, the list itself says why there are none. */
  readonly hasMessages: boolean;
  readonly onJoin: () => void;
  /** Asks again for the messages that did not come. */
  readonly onRetry: () => void;
  /** The message that the address named was not found. */
  readonly isMissing: boolean;
  readonly onDismissMissing: () => void;
}

/**
 * What the reader should know about the messages under it. The status element
 * stays in the page, so that a notice is announced.
 */
export function ListNotices({
  view: { missed, refusal },
  hasMessages,
  onJoin,
  onRetry,
  isMissing,
  onDismissMissing,
}: ListNoticesProps) {
  return (
    // oxlint-disable-next-line jsx-a11y/prefer-tag-over-role -- `output` may not hold paragraphs.
    <div role="status" className="shrink-0 empty:hidden">
      {hasMessages && refusal !== null ? (
        <ListNotice action="Join again" onAction={onJoin}>
          You are not in this channel. {readableText(refusal)}
        </ListNotice>
      ) : null}
      {hasMessages && missed ? (
        <ListNotice action="Try again" onAction={onRetry}>
          Some messages from while you were away did not load.
        </ListNotice>
      ) : null}
      {isMissing ? (
        <ListNotice action="Close" onAction={onDismissMissing}>
          The message was not found. It may be too old to load here.
        </ListNotice>
      ) : null}
    </div>
  );
}
