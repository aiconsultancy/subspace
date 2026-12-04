import { useId } from "react";
import { toast } from "sonner";

import { Callout } from "@/components/patterns/Callout.tsx";
import { Button } from "@/components/ui/button.tsx";
import { formatRemaining } from "@/lib/format/countdown.ts";

import { useNow } from "./use-now.ts";

import type { IssuedInvite } from "@/integrations/pairing/types.ts";

export interface IssuedInviteViewProps {
  readonly invite: IssuedInvite;
  readonly onAnother: () => void;
}

/** The invite, shown once with its countdown and a copy button. */
export function IssuedInviteView({ invite, onAnother }: IssuedInviteViewProps) {
  const now = useNow();
  const fieldId = useId();
  const remaining = Date.parse(invite.expiresAt) - now;
  const expired = remaining <= 0;

  const copy = async () => {
    try {
      await globalThis.navigator.clipboard.writeText(invite.invite);
      toast.success("Invite copied.");
    } catch {
      toast.error("The invite could not be copied. Select it and copy it.");
    }
  };

  return (
    <div className="flex flex-col gap-3">
      <label htmlFor={fieldId} className="text-[13px] font-medium">
        Invite
      </label>
      <div className="flex gap-2">
        <input
          id={fieldId}
          readOnly
          value={expired ? "" : invite.invite}
          placeholder="Expired"
          onFocus={(event) => {
            event.currentTarget.select();
          }}
          className="h-9 min-w-0 flex-1 rounded-md border border-input bg-background px-3 font-mono text-[12.5px] text-foreground focus-visible:outline-2 focus-visible:outline-offset-1 focus-visible:outline-solid focus-visible:outline-ring"
        />
        <Button
          variant="outline"
          disabled={expired}
          onClick={() => {
            void copy();
          }}
        >
          Copy
        </Button>
      </div>
      <p className="text-[13px]">
        {expired ? (
          "This invite has expired."
        ) : (
          <>
            Works once, for{" "}
            <span className="font-medium tabular-nums">
              {formatRemaining(remaining)}
            </span>{" "}
            more.
          </>
        )}
      </p>
      <Callout tone="warning" title="Treat it like a password">
        Whoever has this invite can sign in as you until it is used or expires.
        It is shown only now. A new invite replaces this one.
      </Callout>
      <Button variant="ghost" className="self-start" onClick={onAnother}>
        Create another invite
      </Button>
    </div>
  );
}
