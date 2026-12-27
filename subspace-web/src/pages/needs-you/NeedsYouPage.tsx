import { Link } from "@tanstack/react-router";

import { EmptyState } from "@/components/patterns/EmptyState.tsx";
import { PageHeader } from "@/components/patterns/PageHeader.tsx";
import { RefreshNotice } from "@/components/patterns/RefreshNotice.tsx";
import { Skeleton } from "@/components/patterns/Skeleton.tsx";
import { buttonVariants } from "@/components/ui/button.tsx";

import { LoadFailed } from "./LoadFailed.tsx";
import { NeedList } from "./NeedList.tsx";
import { describeKinds, listNeeds } from "./needs.ts";
import { useNeedsYou } from "./use-needs-you.ts";

/**
 * The home page: the person's open decisions, unread mentions and, for
 * administrators, people awaiting access, in one list, newest first. Each
 * source loads, fails and refreshes on its own; none hides the others.
 */
export function NeedsYouPage() {
  const sources = useNeedsYou();
  const { rows, rest } = listNeeds(sources);
  const missing = sources.filter(({ read }) => read.data === undefined);

  // Still failed while it is tried again, so the notice does not come and go.
  const failed = missing.filter(({ read }) => read.isFetchedAfterMount);
  const loading = missing.length > failed.length;

  const listed = rows.length + rest.length > 0;

  return (
    <>
      <PageHeader
        title="Needs you"
        description="What waits for you, newest first."
        width="narrow"
        actions={
          <Link
            to="/issues/mine"
            className={buttonVariants({ size: "sm", variant: "outline" })}
          >
            My issues
          </Link>
        }
      />
      <div className="flex flex-col gap-4">
        <RefreshNotice
          failed={sources.some(({ read }) => read.isRefetchError)}
        />
        {failed.length > 0 ? <LoadFailed sources={failed} /> : null}
        <NeedList rows={rows} rest={rest} />
        {loading ? (
          <Skeleton variant="rows" label="Loading what needs you" />
        ) : null}
        {listed || loading || failed.length > 0 ? null : (
          <EmptyState
            framed
            icon="check"
            heading="Nothing needs you"
            actions={
              <Link
                to="/issues/mine"
                className={buttonVariants({ size: "sm" })}
              >
                Go to My issues
              </Link>
            }
          >
            New {describeKinds(sources)} appear here.
          </EmptyState>
        )}
      </div>
    </>
  );
}
