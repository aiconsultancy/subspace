export interface RefTextProps {
  /** Plain text that may contain issue, decision or document keys. */
  readonly text: string;
}

/**
 * Plain text with issue, decision and document keys shown as reference tiles.
 *
 * Placeholder: shows the text as it is until the content work lands.
 */
export function RefText({ text }: RefTextProps) {
  return <span>{text}</span>;
}
