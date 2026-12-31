import { RefText } from "@/components/content/index.ts";
import { RefMark } from "@/components/content/RefMark.tsx";
import { Avatar } from "@/components/patterns/Avatar.tsx";
import { DateText } from "@/components/patterns/DateText.tsx";
import { textLinkClass } from "@/components/patterns/classes.ts";
import { useLiveRefs } from "@/integrations/refs/queries.ts";
import { wholeRef } from "@/lib/refs/whole-ref.ts";

import type { ActivityLine } from "@/pages/issues/activity.ts";

export interface ActivityListProps {
  readonly lines: readonly ActivityLine[];
  /** Older entries exist than the ones read. */
  readonly more: boolean;
}

/** One line per change, oldest first: who, what, when. */
export function ActivityList({ lines, more }: ActivityListProps) {
  useLiveRefs(
    lines.flatMap(({ decision }) => wholeRef(decision?.key ?? "") ?? []),
  );

  if (lines.length === 0) return null;

  return (
    <div className="flex flex-col gap-1">
      <ol className="flex flex-col">
        {lines.map((line) => (
          <li
            key={line.id}
            className="flex items-center gap-2 border-b border-line py-2 text-[13px]"
          >
            <Avatar
              name={line.actorName}
              kind={line.agent ? "agent" : "human"}
              size="sm"
              decorative
            />
            <span className="min-w-0 flex-1">
              <strong className="font-semibold">{line.actorName}</strong>{" "}
              <RefText text={line.text} />
              {line.decision === null ? null : (
                <>
                  {" "}
                  <RefMark
                    kind="decision"
                    refKey={line.decision.id}
                    label={line.decision.key}
                    revision={null}
                  />
                </>
              )}
              {line.pullRequest === null ? null : (
                <>
                  {" "}
                  <a
                    href={line.pullRequest.url}
                    aria-label={line.pullRequest.label}
                    target="_blank"
                    rel="noopener noreferrer"
                    className={textLinkClass}
                  >
                    pull request
                  </a>
                </>
              )}
            </span>
            <span className="shrink-0 text-xs text-muted-foreground">
              <DateText value={line.at} />
            </span>
          </li>
        ))}
      </ol>
      {more ? (
        <p className="text-xs text-muted-foreground">
          Showing the latest changes.
        </p>
      ) : null}
    </div>
  );
}
