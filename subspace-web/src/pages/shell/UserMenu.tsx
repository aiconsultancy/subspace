import { cn } from "cn";
import { Suspense, lazy, useEffect, useId, useRef, useState } from "react";

import { Avatar } from "@/components/patterns/Avatar.tsx";
import { Icon } from "@/components/patterns/Icon.tsx";
import { Button } from "@/components/ui/button.tsx";
import { useServices } from "@/app/services-context.ts";
import {
  describeRole,
  displayNameOf,
} from "@/integrations/identity/identity.ts";
import { useIdentity } from "@/integrations/identity/queries.ts";

/* The mock tools exist only in the mock build; production drops them. */
const MockTools =
  import.meta.env.MODE === "mock"
    ? lazy(async () => {
        const module = await import("@/mocks/MockTools.tsx");

        return { default: module.MockTools };
      })
    : null;

/* The pairing drawer loads when someone first opens it. */
const PairDeviceDrawer = lazy(async () => {
  const module = await import("./pair-device/PairDeviceDrawer.tsx");

  return { default: module.PairDeviceDrawer };
});

export interface UserMenuProps {
  readonly onSignOut: () => void;
}

const focusable =
  "button, select, input, a[href], [tabindex]:not([tabindex='-1'])";

/**
 * The account button at the right of the top bar and its panel: who is
 * signed in, their role, Pair another device (where the API pairs devices),
 * and sign out (plus the mock tools in mock mode).
 * Escape, a click outside or tabbing away closes it.
 */
export function UserMenu({ onSignOut }: UserMenuProps) {
  const identity = useIdentity();
  const { auth } = useServices();
  const [open, setOpen] = useState(false);
  const [pairing, setPairing] = useState(false);
  const buttonRef = useRef<HTMLButtonElement>(null);
  const panelRef = useRef<HTMLFieldSetElement>(null);
  const rootRef = useRef<HTMLDivElement>(null);
  const panelId = useId();
  const account = auth.getState().account;
  const name = displayNameOf(identity, account?.name);
  const email = identity.me.email ?? account?.username ?? null;
  const role = describeRole(identity);

  const canPair =
    identity.me.kind === "human" &&
    auth.getState().providers.some((provider) => provider.kind === "pairing");

  useEffect(() => {
    if (!open) return;

    panelRef.current?.querySelector<HTMLElement>(focusable)?.focus();

    const outside = (target: EventTarget | null) =>
      target instanceof Node && !rootRef.current?.contains(target);

    const onPointerDown = (event: PointerEvent) => {
      if (outside(event.target)) setOpen(false);
    };

    const onFocusIn = (event: FocusEvent) => {
      if (outside(event.target)) setOpen(false);
    };

    const onKeyDown = (event: KeyboardEvent) => {
      if (event.key !== "Escape") return;

      setOpen(false);
      buttonRef.current?.focus();
    };

    document.addEventListener("pointerdown", onPointerDown);
    document.addEventListener("focusin", onFocusIn);
    document.addEventListener("keydown", onKeyDown);

    return () => {
      document.removeEventListener("pointerdown", onPointerDown);
      document.removeEventListener("focusin", onFocusIn);
      document.removeEventListener("keydown", onKeyDown);
    };
  }, [open]);

  return (
    <div ref={rootRef} className="relative ml-auto">
      <button
        ref={buttonRef}
        type="button"
        aria-controls={panelId}
        aria-expanded={open}
        onClick={() => {
          setOpen((value) => !value);
        }}
        className="flex rounded-[7px] focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-solid focus-visible:outline-ring"
      >
        <Avatar name={name} decorative />
        <span className="sr-only">Account: {name}</span>
      </button>
      <fieldset
        ref={panelRef}
        id={panelId}
        aria-label="Account"
        hidden={!open}
        className={cn(
          "absolute top-full right-0 z-50 m-0 mt-2 w-[min(320px,calc(100vw-32px))] min-w-0 flex-col gap-3.5 rounded-xl border border-line bg-popover p-4 text-popover-foreground shadow-xl",
          open ? "flex" : "hidden",
        )}
      >
        <div className="flex items-start gap-3">
          <Avatar name={name} size="lg" decorative />
          <div className="flex min-w-0 flex-col gap-0.5">
            <p className="font-semibold text-strong">{name}</p>
            {email === null ? null : (
              <p className="text-xs break-all text-muted-foreground">{email}</p>
            )}
            <p className="mt-1 self-start rounded-full bg-muted px-2 py-0.5 text-xs text-muted-foreground">
              {role}
            </p>
          </div>
        </div>
        {MockTools ? (
          <Suspense fallback={null}>
            <MockTools signedIn />
          </Suspense>
        ) : null}
        {canPair ? (
          <Button
            variant="ghost"
            size="sm"
            className="self-start"
            onClick={() => {
              setOpen(false);
              setPairing(true);
            }}
          >
            <Icon name="devices" />
            Pair another device
          </Button>
        ) : null}
        <Button
          variant="outline"
          size="sm"
          className="self-start"
          onClick={() => {
            setOpen(false);
            onSignOut();
          }}
        >
          <Icon name="signOut" />
          Sign out
        </Button>
      </fieldset>
      {pairing ? (
        <Suspense fallback={null}>
          <PairDeviceDrawer open onOpenChange={setPairing} />
        </Suspense>
      ) : null}
    </div>
  );
}
