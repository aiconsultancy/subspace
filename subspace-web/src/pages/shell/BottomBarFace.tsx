import { Icon } from "@/components/patterns/Icon.tsx";

import { RailBadge } from "./RailBadge.tsx";

import type { IconName } from "@/components/patterns/Icon.tsx";

export interface BottomBarFaceProps {
  readonly icon: IconName;
  readonly label: string;
  readonly count?: number | undefined;
  /** What the count is of, for screen readers. */
  readonly counted?: string | undefined;
}

/** An entry's icon and label in the bottom bar, with a count on the icon's shoulder. */
export function BottomBarFace({
  icon,
  label,
  count = 0,
  counted = "",
}: BottomBarFaceProps) {
  return (
    <>
      <Icon name={icon} size={20} className="shrink-0" />
      <span className="max-w-full truncate">{label}</span>
      {count > 0 ? (
        <span className="absolute top-0.5 left-1/2 ml-1.5 flex short:static short:ml-0">
          <RailBadge label={counted}>{count}</RailBadge>
        </span>
      ) : null}
    </>
  );
}
