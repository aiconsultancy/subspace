import { Button } from "@/components/ui/button.tsx";
import type { useInboxSelection } from "./use-inbox-selection.ts";

export function InboxSelection({
  selection,
  busy,
  more,
}: {
  readonly selection: ReturnType<typeof useInboxSelection>;
  readonly busy: boolean;
  readonly more: boolean;
}) {
  const { selected, retry } = selection;

  return (
    <fieldset
      disabled={busy}
      aria-label="Select notifications"
      className="flex flex-wrap items-center gap-2 text-sm"
    >
      <Button
        type="button"
        size="sm"
        variant="outline"
        onClick={() => {
          selection.selectLoaded();
        }}
      >
        Select loaded
      </Button>
      {more ? (
        <Button
          type="button"
          size="sm"
          variant="outline"
          onClick={() => {
            selection.selectAll();
          }}
        >
          Select all matching
        </Button>
      ) : null}
      {selection.expandFailed && more ? (
        <span role="alert">
          Could not load every page. Select all matching to try again.
        </span>
      ) : null}
      {selection.more && more ? (
        <output>
          More pages remain. Select all matching again to continue.
        </output>
      ) : null}
      {selected.size > 0 ? (
        <>
          <output className="font-semibold">{selected.size} selected</output>
          {retry === undefined ? (
            <>
              <Button
                type="button"
                size="sm"
                onClick={() => {
                  selection.mark(true);
                }}
              >
                Mark selected read
              </Button>
              <Button
                type="button"
                size="sm"
                variant="outline"
                onClick={() => {
                  selection.mark(false);
                }}
              >
                Mark selected unread
              </Button>
            </>
          ) : (
            <>
              <span role="alert">
                Only failed notifications remain selected.
              </span>
              <Button
                type="button"
                size="sm"
                onClick={() => {
                  selection.mark(retry);
                }}
              >
                Retry failed
              </Button>
            </>
          )}
          <Button
            type="button"
            size="sm"
            variant="ghost"
            onClick={() => {
              selection.clear();
            }}
          >
            Clear selection
          </Button>
        </>
      ) : null}
    </fieldset>
  );
}
