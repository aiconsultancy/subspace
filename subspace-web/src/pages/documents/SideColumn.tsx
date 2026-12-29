import { ReviewSettings } from "./reviews/ReviewSettings.tsx";
import { ToggleTabs } from "@/components/patterns/ToggleTabs.tsx";
import { DocumentDetails } from "@/pages/projects/DocumentDetails.tsx";

import { CommentsPanel } from "./comments/CommentsPanel.tsx";

import type { ReactNode } from "react";
import type { ProjectDocument } from "@/integrations/documents/types.ts";
import type { DocumentComments } from "./comments/use-document-comments.ts";

interface SideColumnProps {
  readonly document: ProjectDocument;
  readonly comments: DocumentComments;
  readonly revisions?: ReactNode;
}

/** What stands beside a document: its comments, or its details and revisions. */
export function SideColumn({ document, comments, revisions }: SideColumnProps) {
  const { tab, setTab, count } = comments;

  return (
    <>
      <ToggleTabs
        label="Side column"
        items={[
          { id: "comments", label: "Comments", count },
          { id: "details", label: "Details" },
        ]}
        current={tab}
        onSelect={setTab}
      />
      {/* Stays while the details show, with how its writes went. */}
      <div hidden={tab !== "comments"}>
        <CommentsPanel comments={comments} />
      </div>
      {tab === "details" ? (
        <>
          <DocumentDetails document={document} />
          <ReviewSettings document={document} />
          {revisions}
        </>
      ) : null}
    </>
  );
}
