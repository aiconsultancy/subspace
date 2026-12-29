import {
  attachmentPolicy,
  checkAttachment,
} from "@/lib/files/attachment-rules.ts";
import { formatFileSize } from "@/lib/files/file-kind.ts";

const policy = {
  ...attachmentPolicy,
  noun: "project files",
  typeRefusal:
    "Choose an image, PDF, Word, Excel, PowerPoint, text, Markdown or Mermaid file.",
};

export const accept = Object.keys(policy.types)
  .map((extension) => `.${extension}`)
  .join(",");

export function checkSelection(file: File) {
  const size = formatFileSize(file.size);

  if (file.size > policy.maxBytes)
    return {
      accepted: false as const,
      refusal: "Choose a file up to 10 MB (10,000,000 bytes).",
      size,
    };

  return { ...checkAttachment(file, policy), size };
}
