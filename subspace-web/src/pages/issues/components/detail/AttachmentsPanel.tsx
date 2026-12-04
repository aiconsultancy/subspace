import { FileTiles } from "@/components/content/index.ts";
import { useAttachments } from "@/integrations/issues/queries.ts";
import { issueFiles } from "@/pages/issues/components/issue-files.ts";

import { Panel } from "@/components/patterns/Panel.tsx";

/** The issue's files as tiles that open the file viewer. */
export function AttachmentsPanel({ issueKey }: { readonly issueKey: string }) {
  const attachments = useAttachments(issueKey, true);
  const items = attachments.data ?? [];

  if (items.length === 0) return null;

  return (
    <Panel title="Attachments" count={String(items.length)}>
      <FileTiles label="Attachments" files={issueFiles(items)} />
    </Panel>
  );
}
