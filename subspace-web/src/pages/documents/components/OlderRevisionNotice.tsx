import { Link } from "@tanstack/react-router";

import { Callout } from "@/components/patterns/Callout.tsx";
import { revisionSearch } from "@/lib/document-search.ts";

export interface OlderRevisionNoticeProps {
  readonly reference: string;
  readonly shown: number;
  readonly latest: number;
}

/** Says that the revision on screen is not the latest, and links to it. */
export function OlderRevisionNotice({
  reference,
  shown,
  latest,
}: OlderRevisionNoticeProps) {
  return (
    <Callout tone="warning" role="note">
      This is revision {shown}. The latest is revision {latest}.{" "}
      <Link
        to="/documents/$reference"
        params={{ reference }}
        search={(previous) => revisionSearch(previous)}
        activeOptions={{ exact: true }}
        className="rounded-sm font-semibold text-strong underline underline-offset-2 focus-visible:outline-2 focus-visible:outline-offset-1 focus-visible:outline-solid focus-visible:outline-ring"
      >
        Read revision {latest}
      </Link>
    </Callout>
  );
}
