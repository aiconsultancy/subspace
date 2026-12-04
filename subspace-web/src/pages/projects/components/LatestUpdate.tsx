import { Markdown } from "@/components/content/index.ts";
import { DateText } from "@/components/patterns/DateText.tsx";
import { PersonChip } from "@/components/patterns/PersonChip.tsx";
import { Skeleton } from "@/components/patterns/Skeleton.tsx";
import { StatusLozenge } from "@/components/patterns/StatusLozenge.tsx";

import type { ProjectUpdate } from "@/integrations/project-updates/types.ts";

export interface LatestUpdateProps {
  /** Null when the project has none; undefined while loading. */
  readonly update: ProjectUpdate | null | undefined;
  readonly failed: boolean;
}

const note = "text-[13px] text-muted-foreground";

/** The project's latest update: health, date, author and text. */
export function LatestUpdate({ update, failed }: LatestUpdateProps) {
  return (
    <>
      <h3 className="mt-5 mb-2 text-heading font-semibold text-strong">
        Latest update
      </h3>
      {update === undefined && !failed ? (
        <Skeleton count={2} label="Loading the latest update" />
      ) : null}
      {update === undefined && failed ? (
        <p className={note}>The latest update did not load.</p>
      ) : null}
      {update === null ? <p className={note}>No project updates yet.</p> : null}
      {update ? (
        <div className="flex flex-col gap-2 text-[13px]">
          <p className="flex items-center gap-2">
            <StatusLozenge kind="health" value={update.health} />
            <span className="text-muted-foreground">
              <DateText value={update.createdAt} />
            </span>
          </p>
          <PersonChip
            person={{
              name: update.author.displayName,
              kind: update.author.kind,
              former: update.author.isFormerMember,
            }}
          />
          {update.body === null || update.body.trim() === "" ? null : (
            <Markdown source={update.body} />
          )}
        </div>
      ) : null}
    </>
  );
}
