import { cn } from "cn";

export interface DocumentThumbProps {
  /** The label chip: the document type, or "Doc". */
  readonly label: string;
  /** Tile (default) or the small one in the viewer's header and strip. */
  readonly size?: "tile" | "small";
}

/** A page with a folded corner and a label chip, standing for a Subspace document. */
export function DocumentThumb({ label, size = "tile" }: DocumentThumbProps) {
  const small = size === "small";

  return (
    <span
      aria-hidden="true"
      className={cn(
        "relative flex flex-col items-center justify-end rounded-sm border border-line bg-card",
        small ? "h-9 w-7 pb-1" : "h-24 w-[72px] pb-2.5",
      )}
    >
      <span
        className={cn(
          "absolute inset-x-0 top-0 rounded-t-sm bg-primary",
          small ? "h-1.5" : "h-3",
        )}
      />
      {small ? null : (
        <span className="mb-2 flex w-11 flex-col gap-1.5">
          <span className="h-px bg-line" />
          <span className="h-px bg-line" />
          <span className="h-px bg-line" />
        </span>
      )}
      <span
        className={cn(
          "max-w-full truncate rounded-sm border border-primary/50 px-1 font-semibold text-primary uppercase",
          small ? "text-[7px]" : "text-[10px]",
        )}
      >
        {label}
      </span>
    </span>
  );
}
