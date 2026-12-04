import { useState } from "react";
import { toast } from "sonner";

import { DateText } from "@/components/patterns/DateText.tsx";
import { Button } from "@/components/ui/button.tsx";
import { useRevokeDevice } from "@/integrations/pairing/mutations.ts";

import type { Device } from "@/integrations/pairing/types.ts";

export interface DeviceRowProps {
  readonly device: Device;
}

/** One paired device: its name, dates, and Remove with a confirmation. */
export function DeviceRow({ device }: DeviceRowProps) {
  const revoke = useRevokeDevice();
  const [confirming, setConfirming] = useState(false);
  const name = device.label ?? "Unnamed device";
  const removable = device.revokedAt === null && !device.current;

  const remove = () => {
    revoke.mutate(device.id, {
      onSuccess: () => {
        setConfirming(false);
        toast.success(`${name} removed.`);
      },
      onError: () => {
        toast.error(`${name} was not removed. Try again.`);
      },
    });
  };

  return (
    <li className="flex flex-col gap-2 border-t border-line py-3 first:border-t-0">
      <div className="flex flex-wrap items-baseline gap-x-2 gap-y-1">
        <span
          className={
            device.revokedAt === null
              ? "font-medium text-strong"
              : "text-muted-foreground line-through"
          }
        >
          {name}
        </span>
        {device.current ? (
          <span className="rounded-full bg-muted px-2 py-0.5 text-xs text-muted-foreground">
            This browser
          </span>
        ) : null}
      </div>
      <p className="text-xs text-muted-foreground">
        {device.revokedAt === null ? (
          <>
            Paired <DateText value={device.createdAt} />
            {" · "}
            {device.lastUsedAt === null ? (
              "never used"
            ) : (
              <>
                last used <DateText value={device.lastUsedAt} format="age" />
              </>
            )}
          </>
        ) : (
          <>
            Removed <DateText value={device.revokedAt} />
          </>
        )}
      </p>
      {removable && !confirming ? (
        <Button
          variant="outline"
          size="sm"
          className="self-start"
          aria-label={`Remove ${name}`}
          onClick={() => {
            setConfirming(true);
          }}
        >
          Remove
        </Button>
      ) : null}
      {removable && confirming ? (
        <div className="flex flex-col gap-2 rounded-lg border border-line p-3">
          <p>
            Remove {name}? It is signed out at once, and devices paired with its
            invites are removed too.
          </p>
          <div className="flex gap-2">
            <Button
              variant="destructive"
              size="sm"
              disabled={revoke.isPending}
              aria-busy={revoke.isPending}
              onClick={remove}
            >
              {revoke.isPending ? "Removing…" : "Remove device"}
            </Button>
            <Button
              variant="ghost"
              size="sm"
              onClick={() => {
                setConfirming(false);
              }}
            >
              Cancel
            </Button>
          </div>
        </div>
      ) : null}
    </li>
  );
}
