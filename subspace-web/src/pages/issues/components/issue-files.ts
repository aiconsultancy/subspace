import { attachmentFile } from "@/components/content/index.ts";

import type { Attachment } from "@/integrations/issues/types.ts";

/**
 * Issue and comment files as tiles. The content components take the
 * attachment schema with `expiresAt`; the issue endpoints leave it out, as
 * their files don't expire.
 */
export function issueFiles(files: readonly Attachment[]) {
  return files.map((file) => attachmentFile({ ...file, expiresAt: null }));
}
