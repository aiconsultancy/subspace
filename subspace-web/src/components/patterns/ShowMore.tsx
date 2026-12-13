import { Button } from "@/components/ui/button.tsx";

interface ShowMoreProps {
  readonly hasMore: boolean;
  readonly loading: boolean;
  readonly problem: string | null;
  readonly onMore: () => void;
}

/** A cursor-paged list's next-page action and any failure loading that page. */
export function ShowMore({ hasMore, loading, problem, onMore }: ShowMoreProps) {
  return (
    <>
      {hasMore ? (
        <div className="mt-4 flex justify-center">
          <Button
            size="sm"
            variant="outline"
            disabled={loading}
            onClick={onMore}
          >
            {loading ? "Loading…" : "Show more"}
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
