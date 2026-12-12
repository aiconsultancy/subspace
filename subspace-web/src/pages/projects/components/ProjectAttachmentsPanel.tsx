import { FileTiles } from "@/components/content/index.ts";
import { ConfirmDialog } from "@/components/patterns/ConfirmDialog.tsx";
import { Panel } from "@/components/patterns/Panel.tsx";
import { Button } from "@/components/ui/button.tsx";
import { useProjectAttachments } from "@/integrations/projects/queries.ts";
import { AttachmentDropZone } from "@/pages/issues/components/files/AttachmentDropZone.tsx";
import { UploadList } from "@/pages/issues/components/files/UploadList.tsx";
import { useAttachmentUploads } from "@/pages/issues/components/files/use-target-uploads.ts";

import { ProjectAttachmentActions } from "./ProjectAttachmentActions.tsx";
import { useProjectAttachmentDeletion } from "./use-project-attachment-deletion.ts";

export interface ProjectAttachmentsPanelProps {
  readonly projectKey: string;
  /** The person may add and delete the project's files. */
  readonly canEdit: boolean;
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
}: ProjectAttachmentsPanelProps) {
  const attachments = useProjectAttachments(projectKey);
  const deletion = useProjectAttachmentDeletion(projectKey);

  const { drop, ...uploads } = useAttachmentUploads(
    { key: projectKey, kind: "project" },
    canEdit,
    true,
  );

  const items = attachments.data ?? [];
  const failed = attachments.data === undefined && attachments.isError;

  if (items.length === 0 && !canEdit && !failed) return null;

  return (
    <Panel
      title="Files"
      count={items.length > 0 ? String(items.length) : undefined}
      className="mb-4"
    >
      {/* Dropping files is a shortcut for "Add files", which the keyboard reaches. */}
      <div
        className="flex flex-col gap-3"
        onDragEnter={drop.handleDragEnter}
        onDragOver={drop.handleDragOver}
        onDragLeave={drop.handleDragLeave}
        onDrop={drop.handleDrop}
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
                  canDelete={canEdit && file.removal === "available"}
                  deleting={deletion.pending}
                  onDelete={deletion.handleAsk}
                />
              ),
            }))}
          />
        ) : null}
        {canEdit ? (
          <>
            <UploadList
              label="Files being added"
              entries={uploads.entries}
              onDismiss={uploads.handleDismiss}
              onRetry={uploads.handleRetry}
            />
            <AttachmentDropZone
              dragging={drop.dragging}
              onFiles={uploads.handleFiles}
            />
          </>
        ) : null}
      </div>
      <ConfirmDialog
        open={deletion.asking !== null}
        question={`Delete ${deletion.asking?.fileName ?? "this file"}?`}
        description="The file is removed from the project for everyone. This cannot be undone."
        cancel="Keep file"
        confirm="Delete file"
        busy={deletion.pending}
        onCancel={deletion.handleCancel}
        onConfirm={() => {
          if (deletion.asking !== null) void deletion.confirm(deletion.asking);
        }}
      />
    </Panel>
  );
}
