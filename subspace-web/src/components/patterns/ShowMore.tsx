import { Button } from "@/components/ui/button.tsx";

interface ShowMoreProps {
  /** The button's words (default "Show more"). */
  readonly label?: string;
  readonly hasMore: boolean;
  readonly loading: boolean;
  readonly problem: string | null;
  readonly onMore: () => void;
}

/** A cursor-paged list's next-page action and any failure loading that page. */
export function ShowMore({
  label = "Show more",
  hasMore,
  loading,
  problem,
  onMore,
}: ShowMoreProps) {
  return (
    <>
      {hasMore ? (
        <div className="mt-4 flex justify-center">
          <Button
            size="sm"
            variant="outline"
            className="aria-disabled:opacity-50 max-md:h-11"
            aria-disabled={loading}
            onClick={() => {
              // A disabled button would lose the keyboard focus.
              if (!loading) onMore();
            }}
          >
            {loading ? "Loading…" : label}
          </Button>
        </div>
      ) : null}
      {problem === null ? null : (
        <p role="alert" className="mt-2 text-center text-[13px] text-danger">
          {problem}
        </p>
      )}
    </>
  );
}
