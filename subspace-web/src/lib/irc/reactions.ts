import { foldName } from "./message.ts";

import type { ReactionChange } from "./model.ts";

/** Everyone who chose one reaction on a message. */
export interface ReactionGroup {
  readonly reaction: string;
  /** Their nicks, first come first. */
  readonly nicks: readonly string[];
  /** We are one of them. */
  readonly own: boolean;
}

interface Held {
  readonly change: ReactionChange;
  /** Since when the person has the reaction on the message. */
  readonly since: number;
}

/** Whether `next` happened after `held`, whichever of them came first. */
function isNewer(next: ReactionChange, held: ReactionChange) {
  return (
    next.time > held.time ||
    (next.time === held.time && (next.live || !held.live))
  );
}

/**
 * The reactions on a channel's messages. Changes arrive in any order, since
 * older pages of history come later, so the newest one of each person counts.
 */
export class Reactions {
  private readonly messages = new Map<string, Map<string, Held>>();

  public apply(change: ReactionChange) {
    const { messageId, reaction, account, nick } = change;
    const message = this.messages.get(messageId) ?? new Map<string, Held>();
    const key = `${foldName(account ?? nick)} ${reaction}`;
    const held = message.get(key);

    if (held !== undefined && !isNewer(change, held.change)) return;

    message.set(key, {
      change,
      since: held?.change.added ? held.since : change.time,
    });
    this.messages.set(messageId, message);
  }

  /** The reactions on each message that has any, first come first. */
  public groups(): ReadonlyMap<string, readonly ReactionGroup[]> {
    const groups = new Map<string, readonly ReactionGroup[]>();

    for (const [messageId, message] of this.messages) {
      const added = [...message.values()]
        .filter(({ change }) => change.added)
        .toSorted((a, b) => a.since - b.since);

      if (added.length === 0) continue;

      const byReaction = Map.groupBy(added, ({ change }) => change.reaction);

      groups.set(
        messageId,
        [...byReaction].map(([reaction, people]) => ({
          reaction,
          nicks: people.map(({ change }) => change.nick),
          own: people.some(({ change }) => change.own),
        })),
      );
    }

    return groups;
  }
}
