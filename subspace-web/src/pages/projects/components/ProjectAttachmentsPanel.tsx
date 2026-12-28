import { useRef } from "react";

import { FileTiles } from "@/components/content/index.ts";
import { ConfirmDialog } from "@/components/patterns/ConfirmDialog.tsx";
import { Panel } from "@/components/patterns/Panel.tsx";
import { Button } from "@/components/ui/button.tsx";
import { useIdentity } from "@/integrations/identity/queries.ts";
import { useProjectAttachments } from "@/integrations/projects/queries.ts";
import { FileDropArea } from "@/pages/issues/components/files/FileDropArea.tsx";

import { ProjectAttachmentActions } from "./ProjectAttachmentActions.tsx";
import { useProjectAttachmentDeletion } from "./use-project-attachment-deletion.ts";

export interface ProjectAttachmentsPanelProps {
  readonly projectKey: string;
  /** The person may add and delete the project's files. */
  readonly canEdit: boolean;
  /** The level of the panel's heading (default 3). */
  readonly headingLevel?: 2 | 3;
}

/**
 * The project's own files, newest first, as tiles that open the file
 * viewer. Each offers its short reference to paste into a chat for an
 * agent. People who may edit the project add files (picked, dropped or
 * pasted, each with its progress, and Retry if sending failed) and delete
 * them after confirming. Without files or rights to add them, the panel is
 * hidden; a failed read says so, with Try again.
 */
export function ProjectAttachmentsPanel({
  projectKey,
  canEdit,
  headingLevel = 3,
}: ProjectAttachmentsPanelProps) {
  const { me } = useIdentity();
  const attachments = useProjectAttachments(projectKey);
  const files = useRef<HTMLDivElement>(null);
  const deletion = useProjectAttachmentDeletion(projectKey, files);

  const items = attachments.data ?? [];
  const failed = attachments.data === undefined && attachments.isError;

  if (items.length === 0 && !canEdit && !failed) return null;

  return (
    <Panel
      title="Files"
      headingLevel={headingLevel}
      count={items.length > 0 ? String(items.length) : undefined}
      className="mb-4"
    >
      {/* Focus lands here after a deletion removes the button that asked. */}
      <div
        ref={files}
        tabIndex={-1}
        className="rounded-md outline-none focus-visible:ring-[3px] focus-visible:ring-ring/50"
      >
        <FileDropArea
          target={{ key: projectKey, kind: "project" }}
          canEdit={canEdit}
          pasteEnabled
        >
          {failed ? (
            <div className="flex flex-wrap items-center gap-x-3 gap-y-2">
              <p className="text-[13px] text-muted-foreground">
                The files did not load.
              </p>
              <Button
                size="sm"
                variant="outline"
                onClick={() => {
                  void attachments.refetch();
                }}
              >
                Try again
              </Button>
            </div>
          ) : null}
          {items.length > 0 ? (
            <FileTiles
              label="Project files"
              tiles={items.map((file) => ({
                file: {
                  url: file.url,
                  name: file.fileName,
                  contentType: file.contentType,
                  sizeBytes: file.sizeBytes,
                },
                action: (
                  <ProjectAttachmentActions
                    file={file}
                    canDelete={
                      canEdit &&
                      file.removal === "available" &&
                      (!me.agentRank || file.uploadedBy.userId === me.userId)
                    }
                    deleting={deletion.pending}
                    onDelete={deletion.handleAsk}
                  />
                ),
              }))}
            />
          ) : null}
        </FileDropArea>
      </div>
      <ConfirmDialog
        open={deletion.asking !== null}
        question={`Delete ${deletion.asking?.fileName ?? "this file"}?`}
        description="The file is removed from the project for everyone. This cannot be undone."
        cancel="Keep file"
        confirm="Delete file"
        busy={deletion.pending}
        onCancel={deletion.handleCancel}
        onCloseAutoFocus={deletion.handleClosed}
        onConfirm={(event) => {
          // The question stays open, busy, until the delete settles.
          event.preventDefault();
          deletion.handleConfirm();
        }}
      />
    </Panel>
  );
}
