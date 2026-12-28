import { Callout } from "@/components/patterns/Callout.tsx";
import { Button } from "@/components/ui/button.tsx";

import type { UnsentMessage } from "@/integrations/chat/drafts.ts";

export interface UnsentNoticeProps {
  readonly text: string;
  readonly result: NonNullable<UnsentMessage["result"]>;
  readonly canSend: boolean;
  readonly onSendAgain: () => void;
  readonly onEdit: () => void;
  readonly onDismiss: () => void;
}

/** A message that the server refused, or that may not have reached it. */
export function UnsentNotice({
  text,
  result,
  canSend,
  onSendAgain,
  onEdit,
  onDismiss,
}: UnsentNoticeProps) {
  const isRefused = result.status === "refused";

  return (
    <Callout
      tone={isRefused ? "error" : "warning"}
      title={isRefused ? "Not sent" : "Not confirmed"}
    >
      <p className="wrap-anywhere">
        {isRefused
          ? result.reason
          : "It may have arrived. Check the messages before you send it again."}
      </p>
      <p className="mt-1 line-clamp-3 whitespace-pre-wrap text-strong wrap-anywhere">
        {text}
      </p>
      <div className="mt-2 flex flex-wrap gap-2">
        <Button
          variant="outline"
          size="sm"
          className="max-md:h-11"
          disabled={!canSend}
          onClick={onSendAgain}
        >
          Send again
        </Button>
        <Button
          variant="ghost"
          size="sm"
          className="max-md:h-11"
          onClick={onEdit}
        >
          Edit
        </Button>
        <Button
          variant="ghost"
          size="sm"
          className="max-md:h-11"
          onClick={onDismiss}
        >
          Dismiss
        </Button>
      </div>
    </Callout>
  );
}
