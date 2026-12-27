import { Icon } from "@/components/patterns/Icon.tsx";

export interface StepMarkProps {
  readonly state: "done" | "failed" | "past" | "running";
}

/** How a step of a request went; its words say the same. */
export function StepMark({ state }: StepMarkProps) {
  if (state === "done")
    return <Icon name="check" className="shrink-0 text-success" />;

  if (state === "failed")
    return <Icon name="alert" className="shrink-0 text-danger" />;

  return (
    <span
      aria-hidden="true"
      className="flex size-4 shrink-0 items-center justify-center"
    >
      {state === "running" ? (
        <span className="size-3 animate-spin rounded-full border-2 border-primary border-t-transparent motion-reduce:animate-none" />
      ) : (
        <span className="size-1.5 rounded-full bg-muted-foreground" />
      )}
    </span>
  );
}
