import { Drawer } from "@/components/patterns/Drawer.tsx";

import { DevicesSection } from "./DevicesSection.tsx";
import { InviteSection } from "./InviteSection.tsx";

export interface PairDeviceDrawerProps {
  readonly open: boolean;
  readonly onOpenChange: (open: boolean) => void;
}

/**
 * "Pair another device", from the account menu: a one-time invite for
 * another of the person's own devices, and the devices already paired,
 * with this browser marked and the others removable. The invite lives only
 * in this drawer: closing it forgets the invite.
 */
export function PairDeviceDrawer({
  open,
  onOpenChange,
}: PairDeviceDrawerProps) {
  return (
    <Drawer
      open={open}
      onOpenChange={onOpenChange}
      title="Pair another device"
      description="Create a one-time invite for another of your devices, and see the devices you have paired."
    >
      {open ? (
        <div className="flex flex-col gap-6">
          <InviteSection />
          <DevicesSection />
        </div>
      ) : null}
    </Drawer>
  );
}
