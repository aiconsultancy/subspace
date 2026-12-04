export interface ViewerStatusProps {
  /** "Loading <title>…", "Preparing <title>…". */
  readonly text: string;
}

/** A centred status with a spinner while something loads or draws. */
export function ViewerStatus({ text }: ViewerStatusProps) {
  return (
    <div className="flex size-full items-center justify-center p-6">
      <output className="flex items-center gap-2.5 text-muted-foreground">
        <span
          aria-hidden="true"
          className="size-[18px] animate-spin rounded-full border-2 border-current border-t-transparent motion-reduce:animate-none"
        />
        {text}
      </output>
    </div>
  );
}
