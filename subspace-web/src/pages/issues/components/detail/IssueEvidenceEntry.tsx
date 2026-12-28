import { useId, useRef } from "react";

import { Markdown } from "@/components/content/Markdown.tsx";
import { Button } from "@/components/ui/button.tsx";
import { useIssuePullRequests } from "@/integrations/issues/queries.ts";

import { IssueEvidenceByline } from "./IssueEvidenceByline.tsx";
import { IssueEvidenceGallery } from "./IssueEvidenceGallery.tsx";
import { IssueEvidenceForm } from "./IssueEvidenceForm.tsx";

import type { FocusEventHandler } from "react";
import type {
  EvidenceIssue,
  IssueEvidence,
} from "@/integrations/issues/types.ts";

interface IssueEvidenceEntryProps {
  readonly entry: IssueEvidence;
  readonly issue: EvidenceIssue;
  readonly canEdit: boolean;
  readonly orphaned: boolean;
  readonly editing: boolean;
  readonly editorOpen: boolean;
  readonly focus: {
    handleFocus: FocusEventHandler<HTMLElement>;
    handleBlur: FocusEventHandler<HTMLElement>;
  };
  readonly onHeading: (heading: HTMLHeadingElement | null) => void;
  readonly onEdit: (opener: HTMLButtonElement) => void;
  readonly onClose: () => void;
  readonly onRecover: (entry: IssueEvidence) => void;
  readonly onRemove: (opener: HTMLButtonElement) => void;
}

/** One entry and its screenshot gallery, with actions for its editor. */
export function IssueEvidenceEntry({
  entry,
  issue,
  canEdit,
  orphaned,
  editing,
  editorOpen,
  focus,
  onHeading,
  onEdit,
  onClose,
  onRecover,
  onRemove,
}: IssueEvidenceEntryProps) {
  const titleId = useId();
  const heading = useRef<HTMLHeadingElement>(null);
  const editButton = useRef<HTMLButtonElement>(null);

  const { data: pulls } = useIssuePullRequests(
    issue.identifier,
    entry.pullRequestUrl !== null,
  );

  return (
    // The article observes focus from its controls for restoration after removal.
    // oxlint-disable-next-line jsx-a11y/no-noninteractive-element-interactions
    <article
      onBlur={focus.handleBlur}
      onFocus={focus.handleFocus}
      aria-label={orphaned ? `${entry.title} (removed)` : undefined}
      aria-labelledby={orphaned ? undefined : titleId}
      className="flex min-w-0 flex-col gap-2.5 py-3 last:pb-0"
    >
      {orphaned ? null : (
        <>
          <div className="flex flex-wrap items-baseline gap-x-2 gap-y-1">
            <h4
              ref={(node) => {
                heading.current = node;
                onHeading(node);
              }}
              id={titleId}
              tabIndex={-1}
              className="min-w-0 flex-1 text-sm font-semibold wrap-anywhere text-strong focus-visible:outline-2 focus-visible:outline-solid focus-visible:outline-ring"
            >
              {entry.title}
            </h4>
            {canEdit ? (
              <div className="flex gap-1">
                <Button
                  ref={editButton}
                  size="xs"
                  variant="ghost"
                  disabled={editorOpen && !editing}
                  aria-expanded={editing}
                  onClick={(event) => {
                    onEdit(event.currentTarget);
                  }}
                >
                  Edit
                </Button>
                <Button
                  size="xs"
                  variant="ghost"
                  disabled={editing}
                  onClick={(event) => {
                    onRemove(event.currentTarget);
                  }}
                >
                  Remove
                </Button>
              </div>
            ) : null}
          </div>
          <IssueEvidenceByline
            entry={entry}
            linkedPull={pulls?.find(({ url }) => url === entry.pullRequestUrl)}
          />
          {entry.note ? (
            <Markdown source={entry.note} fileImages="link" />
          ) : null}
          <IssueEvidenceGallery
            issue={issue}
            entry={entry}
            canEdit={canEdit}
            heading={heading}
            editButton={editButton}
          />
        </>
      )}
      {editing ? (
        <IssueEvidenceForm
          issue={issue}
          entry={entry}
          orphaned={orphaned}
          onClose={onClose}
          onRecover={onRecover}
        />
      ) : null}
    </article>
  );
}
