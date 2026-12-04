import type { FileItem } from "./types.ts";

export interface FileTilesProps {
  readonly files: readonly FileItem[];
  /** The accessible name of the list, for example "Attachments". */
  readonly label: string;
}

/**
 * File tiles with thumbnails; activating one opens the viewer on that file, with the others
 * reachable by the viewer's arrows.
 *
 * Placeholder: lists the file names until the content work lands.
 */
export function FileTiles({ files, label }: FileTilesProps) {
  return (
    <ul aria-label={label} className="flex flex-wrap gap-2">
      {files.map((file) => (
        <li
          key={file.url}
          className="rounded-md border border-line px-2 py-1 text-sm"
        >
          {file.name}
        </li>
      ))}
    </ul>
  );
}
