import { useQuery } from "@tanstack/react-query";
import { FileDiff } from "lucide-react";
import { useEffect, useRef, useState } from "react";

import { useServices } from "@/app/services-context.ts";
import { Button } from "@/components/ui/button.tsx";
import {
  crewCheckoutId,
  crewCheckoutsQuery,
} from "@/integrations/fleets/crew-queries.ts";

import { CheckoutList } from "./CheckoutList.tsx";
import { CrewDiffDialog } from "./CrewDiffDialog.tsx";
import { CrewDiffViewer } from "./CrewDiffViewer.tsx";

import type { CrewShip } from "@/integrations/fleets/crew-queries.ts";

interface CrewDiffsProps {
  readonly ship: CrewShip;
  readonly name: string;
  readonly observerLabel?: string;
}

/** The current ship's checkout entry point, independent of the IRC connection. */
export function CrewDiffs({ ship, name, observerLabel }: CrewDiffsProps) {
  const { api, accessResets } = useServices();
  const [open, setOpen] = useState(false);
  const [selected, setSelected] = useState<string | null>(null);
  const [chooseFirst, setChooseFirst] = useState(false);
  const [returnFocus, setReturnFocus] = useState<string | null>(null);
  const trigger = useRef<HTMLButtonElement>(null);

  useEffect(
    () =>
      accessResets.register(() => {
        setOpen(false);
        setSelected(null);
        setChooseFirst(false);
        setReturnFocus(null);
      }),
    [accessResets],
  );

  const roster = useQuery({
    ...crewCheckoutsQuery(api, ship),
    // A refused observer trigger needs another read before it can return.
    enabled: ({ state }) =>
      observerLabel === undefined ||
      open ||
      (state.data?.refusal ?? null) !== null,
  });

  const refusal = roster.data?.refusal ?? null;
  const resolved = roster.data?.roster;
  const data = resolved?.checkouts;
  const items = data?.items ?? [];

  const only = items.length === 1 ? items[0] : undefined;

  const checkout =
    items.find((item) => crewCheckoutId(item) === selected) ??
    resolved?.omitted.find((item) => crewCheckoutId(item) === selected);

  if (selected !== null && checkout === undefined) setSelected(null);

  if (chooseFirst && !roster.isPending) {
    setChooseFirst(false);

    if (only !== undefined) setSelected(crewCheckoutId(only));
  }

  function close() {
    setOpen(false);
    setSelected(null);
    setChooseFirst(false);
    setReturnFocus(null);
  }

  // Existing deployments without the checkout capability omit the entry point.
  const available =
    refusal === null && (observerLabel !== undefined || !roster.isPending);

  const buttonTitle = only === undefined ? "Crew diffs" : "View diff";

  return (
    <>
      {available ? (
        <Button
          ref={trigger}
          type="button"
          size="sm"
          variant={observerLabel === undefined ? "outline" : "ghost"}
          className={
            observerLabel === undefined
              ? undefined
              : "w-full min-w-0 justify-start"
          }
          aria-haspopup="dialog"
          onClick={() => {
            setSelected(only === undefined ? null : crewCheckoutId(only));
            setChooseFirst(roster.isPending);
            setOpen(true);
          }}
        >
          <FileDiff aria-hidden="true" />
          {observerLabel ?? buttonTitle}
        </Button>
      ) : null}
      {open ? (
        <CrewDiffDialog
          channel={name}
          onClose={close}
          rosterRefreshFailed={roster.isRefetchError && data !== undefined}
          trigger={trigger}
        >
          {checkout && resolved ? (
            <>
              {data?.partial ? (
                <p className="mb-3 text-sm text-muted-foreground">
                  Some crew checkouts are unavailable.
                </p>
              ) : null}
              <CrewDiffViewer
                key={selected}
                ship={{
                  fleetId: ship.fleetId,
                  shipId: ship.shipId,
                  userId: ship.userId,
                  captain: resolved.captain,
                }}
                checkout={checkout}
                onBack={
                  only === checkout
                    ? undefined
                    : () => {
                        setReturnFocus(selected);
                        setSelected(null);
                      }
                }
              />
            </>
          ) : (
            <CheckoutList
              data={data}
              returnFocus={returnFocus}
              error={refusal ?? roster.error}
              onRetry={() => {
                void roster.refetch();
              }}
              onSelect={(item) => {
                setSelected(crewCheckoutId(item));
              }}
            />
          )}
        </CrewDiffDialog>
      ) : null}
    </>
  );
}
