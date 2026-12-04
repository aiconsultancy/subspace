import { cn } from "cn";

export interface LabelTagProps {
  readonly name: string;
  /** The label's `#RRGGBB` colour; anything else uses the first chart tone. */
  readonly colour?: string | null;
}

const hexColour = /^#[\da-f]{6}$/iu;

/** A label as a small pill with its colour dot. */
export function LabelTag({ name, colour }: LabelTagProps) {
  const valid = typeof colour === "string" && hexColour.test(colour);

  return (
    <span className="inline-flex max-w-full items-center gap-1.5 rounded-md border border-line bg-background px-2 py-px text-xs">
      <span
        aria-hidden="true"
        style={valid ? { "--label-colour": colour } : undefined}
        className={cn(
          "size-[7px] shrink-0 rounded-full dark:ring-1 dark:ring-strong/15",
          valid ? "bg-(--label-colour)" : "bg-tone-blue",
        )}
      />
      <span className="truncate">{name}</span>
    </span>
  );
}
