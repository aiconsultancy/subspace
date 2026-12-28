import { useRef } from "react";

import { ListStatus } from "@/components/patterns/ListStatus.tsx";
import { Panel } from "@/components/patterns/Panel.tsx";
import { useLinkedDocuments } from "@/integrations/documents/links.ts";
import { unlessGone } from "@/lib/api/errors.ts";

import { LinkDocuments } from "./LinkDocuments.tsx";
import { LinkedDocuments } from "./LinkedDocuments.tsx";

import type { IssueDetail } from "@/integrations/issues/types.ts";

export interface DocumentsPanelProps {
  readonly issue: IssueDetail;
}

/**
 * The project and initiative documents linked to the issue. Without any it
 * shows only to someone who may link them. The issue's own documents are on
 * the Documents page.
 */
export function DocumentsPanel({ issue }: DocumentsPanelProps) {
  const query = useLinkedDocuments(issue.id);
  const linked = unlessGone(query.data, query.error);
  const heading = useRef<HTMLHeadingElement>(null);

  if (linked?.total === 0 && !linked.canChange) return null;

  return (
    <Panel
      title="Documents"
      headingRef={heading}
      count={linked && linked.total > 0 ? String(linked.total) : undefined}
      action={
        linked?.canChange ? (
          <LinkDocuments issue={issue} linked={linked.items} />
        ) : undefined
      }
    >
      <ListStatus
        query={query}
        loaded={linked !== undefined}
        loading="Loading the documents"
        failed="The documents did not load."
      />
      {linked === undefined ? null : (
        <LinkedDocuments
          issue={issue}
          documents={linked.items}
          canChange={linked.canChange}
          onUnlinked={() => {
            // The row that held the focus has gone.
            heading.current?.focus();
          }}
        />
      )}
    </Panel>
  );
}
