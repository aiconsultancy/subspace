import { Avatar } from "@/components/patterns/Avatar.tsx";
import { DateText } from "@/components/patterns/DateText.tsx";
import { Icon } from "@/components/patterns/Icon.tsx";
import { readSender } from "./sender.ts";
import { replyCount } from "./request-label.ts";
import type { ChatLine } from "@/lib/irc/model.ts";
import type { Officer } from "@/pages/channels/channels.ts";

export interface ReplySummaryProps {
  readonly officers: readonly Officer[];
  readonly answers: readonly ChatLine[];
}

/** A compact preview of the last three replies. */
export function ReplySummary({ officers, answers }: ReplySummaryProps) {
  const latest = answers.at(-1);

  if (!latest) return null;

  const people = new Map<string, ReturnType<typeof readSender>>();

  for (const answer of answers.slice(-3)) {
    const sender = readSender(officers, answer);
    people.set(sender.name, sender);
  }

  return (
    <>
      <span className="flex gap-0.5">
        {[...people.values()].map(({ name, kind }) => (
          <Avatar
            key={name}
            name={name}
            kind={kind}
            decorative
            size="sm"
            className="size-6"
          />
        ))}
      </span>
      <span className="inline-flex items-center gap-1 font-semibold text-link">
        {replyCount(answers.length)}
        <Icon name="chevronRight" size={13} />
      </span>
      <span className="text-sm">
        Last reply{" "}
        <DateText value={new Date(latest.time).toISOString()} format="time" />
      </span>
    </>
  );
}
