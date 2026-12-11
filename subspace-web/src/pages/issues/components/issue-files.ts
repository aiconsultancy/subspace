import { attachmentFile } from "@/components/content/index.ts";

import type { Attachment } from "@/integrations/issues/types.ts";

/**
 * Issue and comment files as tiles. The content components take the
 * attachment schema with `expiresAt`; the issue endpoints leave it out, as
 * their files don't expire.
 */
export function issueFiles(files: readonly Attachment[]) {
  return files.map((file) => issueFile(file));
}

/** One issue or comment file as a tile. */
export function issueFile(file: Attachment) {
  return attachmentFile({ ...file, expiresAt: null });
}

/**
 * Whether a file can be removed (to be restored later), as the API lists
 * it: not while the issue, a comment or a document links to it, nor while
 * the issue is archived.
 */
export function removability(file: Attachment) {
  if (file.removal === "linked") return "linked";

  if (file.removal === "archived") return "archived";

  return "removable";
}

/** Why a linked file stays, in place of its Remove button. */
export const linkedFileReason =
  "Linked from the issue, a comment or a document";
