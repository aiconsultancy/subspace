export interface RowCountProps {
  readonly count: number;
  /** Before the number: `@` for messages that are for the person. */
  readonly sign?: "@";
  /** The count in words, for a screen reader. */
  readonly words: string;
}

/** How much a row of the list holds for the person; nothing for none. */
export function RowCount({ count, sign, words }: RowCountProps) {
  return count === 0 ? null : (
    <span className="shrink-0 text-xs font-semibold text-primary">
      <span aria-hidden="true">
        {sign}
        {count}
      </span>
      <span className="sr-only">{`, ${words}`}</span>
    </span>
  );
}
