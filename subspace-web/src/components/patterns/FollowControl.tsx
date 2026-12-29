import { Button } from "@/components/ui/button.tsx";

interface FollowControlProps {
  readonly following: boolean;
  /** What is followed, in lower case: "issue", "document". */
  readonly what: string;
  /** Why to follow it, while the person does not. */
  readonly reason: string;
  readonly busy: boolean;
  readonly onChange: (following: boolean) => void;
}

/** Follow or Stop following, for everyone who can read the thing. */
export function FollowControl({
  following,
  what,
  reason,
  busy,
  onChange,
}: FollowControlProps) {
  return (
    <div className="flex flex-col items-start gap-2">
      <Button
        variant="secondary"
        size="sm"
        disabled={busy}
        onClick={() => {
          onChange(!following);
        }}
      >
        {following ? "Stop following" : "Follow"}
      </Button>
      <p className="text-xs text-muted-foreground">
        {following ? `You follow this ${what}.` : reason}
      </p>
    </div>
  );
}
