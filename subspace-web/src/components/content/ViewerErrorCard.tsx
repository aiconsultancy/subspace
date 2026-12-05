import { Icon } from "@/components/patterns/Icon.tsx";
import { Button } from "@/components/ui/button.tsx";

export interface ViewerErrorCardProps {
  readonly title: string;
  readonly message: string;
  readonly onRetry: () => void;
}

/** "<title> didn't open", why, and Try again. */
export function ViewerErrorCard({
  title,
  message,
  onRetry,
}: ViewerErrorCardProps) {
  return (
    <div className="flex size-full items-center justify-center overflow-auto p-6">
      <div
        role="alert"
        className="flex max-w-[44ch] flex-col items-center gap-2 text-center"
      >
        <Icon name="alert" size={32} className="text-muted-foreground" />
        <p className="font-semibold text-strong">{title} didn’t open</p>
        <p className="text-muted-foreground">{message}</p>
        <Button size="sm" variant="secondary" onClick={onRetry}>
          Try again
        </Button>
      </div>
    </div>
  );
}
