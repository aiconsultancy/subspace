import { FileDropArea } from "@/pages/issues/components/files/FileDropArea.tsx";
import { useAttachmentUploads } from "@/pages/issues/components/files/use-target-uploads.ts";

import type { ReactNode } from "react";

/** A project's files, then, for people who may edit, those being added and the drop zone. */
export function ProjectFileDrop({
  projectKey,
  canEdit,
  children,
}: {
  readonly projectKey: string;
  readonly canEdit: boolean;
  readonly children: ReactNode;
}) {
  const uploads = useAttachmentUploads(
    { key: projectKey, kind: "project" },
    canEdit,
    true,
  );

  return (
    <FileDropArea uploads={uploads} canEdit={canEdit}>
      {children}
    </FileDropArea>
  );
}
