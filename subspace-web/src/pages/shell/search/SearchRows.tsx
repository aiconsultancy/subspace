import { cn } from "cn";

import type { ResultGroup, SearchRow } from "./groups.ts";

/** The key beside a found record. A document is found by an ID nobody types. */
function recordKey(row: SearchRow) {
  return row.type === "record" && row.record.kind !== "document"
    ? row.record.key
    : undefined;
}

function highlightedText(text: string, term: string) {
  const match =
    term === "" ? -1 : text.toLowerCase().indexOf(term.toLowerCase());

  if (match < 0) return text;

  return (
    <>
      {text.slice(0, match)}
      <mark className="rounded-xs bg-primary/15 text-strong">
        {text.slice(match, match + term.length)}
      </mark>
      {text.slice(match + term.length)}
    </>
  );
}

interface SearchRowsProps {
  readonly id: string;
  readonly groups: readonly ResultGroup[];
  readonly rows: readonly SearchRow[];
  readonly active: number;
  readonly text: string;
  readonly onChoose: (row: SearchRow) => void;
}

export function SearchRows({
  id,
  groups,
  rows,
  active,
  text,
  onChoose,
}: SearchRowsProps) {
  return (
    <div
      id={id}
      // oxlint-disable-next-line jsx-a11y/prefer-tag-over-role -- The palette contains interactive, described options.
      role="listbox"
      aria-label="Search results"
      className="min-h-0 overflow-y-auto px-2 py-1"
    >
      {groups.map(({ name, rows: groupRows, hasMore }) => (
        // oxlint-disable-next-line jsx-a11y/prefer-tag-over-role -- Label a group of options in the custom listbox.
        <div key={name} role="group" aria-label={name} className="pb-2">
          <div
            aria-hidden="true"
            className="px-2 pt-2 pb-1 text-xs font-semibold text-muted-foreground"
          >
            {name}
          </div>
          {groupRows.map((row) => {
            const position = rows.indexOf(row);

            const { title } = "record" in row ? row.record : row;
            const shownKey = recordKey(row);

            return (
              <button
                key={
                  "record" in row
                    ? `${row.record.kind}:${row.record.key}`
                    : row.title
                }
                id={`${id}-${String(position)}`}
                type="button"
                // oxlint-disable-next-line jsx-a11y/prefer-tag-over-role -- The button activates a custom listbox option.
                role="option"
                aria-selected={position === active}
                tabIndex={-1}
                onClick={() => {
                  onChoose(row);
                }}
                onMouseDown={(event) => {
                  event.preventDefault();
                }}
                className={cn(
                  "flex w-full items-baseline gap-2 rounded-md px-2 py-2 text-left text-sm text-strong hover:bg-foreground/8",
                  position === active && "bg-foreground/8",
                )}
              >
                <span className="min-w-0 flex-1">
                  <span className="block truncate">
                    {highlightedText(title, text)}
                  </span>
                  {row.context ? (
                    <span className="block text-xs text-foreground">
                      {row.context}
                    </span>
                  ) : null}
                </span>
                {shownKey ? (
                  <span className="shrink-0 font-mono text-xs text-foreground">
                    {shownKey}
                  </span>
                ) : null}
              </button>
            );
          })}
          {hasMore ? (
            <p className="px-2 pt-1 text-xs text-muted-foreground">
              Refine your search to see more matches.
            </p>
          ) : null}
        </div>
      ))}
    </div>
  );
}
