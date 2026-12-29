import { Callout } from "@/components/patterns/Callout.tsx";
import { ProblemState } from "@/components/patterns/ProblemState.tsx";
import { RefreshNotice } from "@/components/patterns/RefreshNotice.tsx";
import { toApiError } from "@/lib/api/errors.ts";

import type { Conversation } from "./use-conversation.ts";

/** Keep the view switch available even when archived comments fail to load. */
export function ThreadNotice({
  conversation,
}: {
  readonly conversation: Conversation;
}) {
  const { archive } = conversation;
  const { archived, query, notice } = archive;

  if (archived && archive.threads === undefined) {
    return query.error ? (
      <ProblemState
        level={3}
        what="archived threads"
        error={toApiError(query.error)}
        onRetry={() => {
          void query.refetch();
        }}
      />
    ) : (
      <output className="text-[13px] text-muted-foreground">
        Loading archived threads…
      </output>
    );
  }

  return (
    <>
      {notice ? <Callout tone="warning">{notice}</Callout> : null}
      <RefreshNotice
        failed={archived ? query.isRefetchError : conversation.refreshFailed}
      />
    </>
  );
}
