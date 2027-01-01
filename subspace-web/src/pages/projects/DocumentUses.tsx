import { useState } from "react";

import { ListStatus } from "@/components/patterns/ListStatus.tsx";
import { ShowMore } from "@/components/patterns/ShowMore.tsx";
import { useDocumentUses } from "@/integrations/documents/links.ts";
import {
  liveProjectKeys,
  useProjectDirectory,
} from "@/integrations/projects/directory.ts";
import { useWatchProjects } from "@/integrations/live/hooks.ts";
import { unlessGone } from "@/lib/api/errors.ts";

import { DocumentUseGroup } from "./DocumentUseGroup.tsx";

import type { DocumentUse } from "@/integrations/documents/types.ts";

/** Each issue shown is read for its state, so a long list opens in steps. */
const step = 10;

interface DocumentUsesProps {
  readonly documentId: string;
}

function ofKind(
  uses: readonly DocumentUse[],
  kind: DocumentUse["target"]["kind"],
) {
  return uses.filter(({ target }) => target.kind === kind);
}

/** The projects, then the issues, that link to a document and that the person can open. */
export function DocumentUses({ documentId }: DocumentUsesProps) {
  const watched = [...liveProjectKeys(useProjectDirectory().data ?? [])];
  const query = useDocumentUses(documentId, watched);
  const uses = unlessGone(query.data, query.error);
  const [limit, setLimit] = useState(step);

  useWatchProjects(watched);

  const items = uses?.items ?? [];

  const shown = [...ofKind(items, "project"), ...ofKind(items, "issue")].slice(
    0,
    limit,
  );

  return (
    <section aria-labelledby="document-uses" className="flex flex-col gap-3">
      <h3
        id="document-uses"
        className="mt-2 flex items-baseline gap-2 text-sm font-semibold text-strong"
      >
        Used in{" "}
        {uses === undefined ? null : (
          <span className="text-[13px] font-normal text-muted-foreground">
            {uses.total}
          </span>
        )}
      </h3>
      <ListStatus
        query={query}
        loaded={uses !== undefined}
        loading="Loading where this document is used"
        failed="This list did not load."
      />
      {uses?.total === 0 ? (
        <p className="text-[13px] text-muted-foreground">
          No project or issue links to this document.
        </p>
      ) : null}
      <DocumentUseGroup name="Projects" uses={ofKind(shown, "project")} />
      <DocumentUseGroup name="Issues" uses={ofKind(shown, "issue")} />
      <ShowMore
        hasMore={items.length > limit}
        loading={false}
        problem={null}
        onMore={() => {
          setLimit(limit + step);
        }}
      />
    </section>
  );
}
