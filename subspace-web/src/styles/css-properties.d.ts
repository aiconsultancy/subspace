/** Custom properties that components set inline; their rules are in `theme.css`. */
export type { CSSProperties as ReactCssProperties } from "react";

declare module "react" {
  interface CSSProperties {
    /** The avatar hue in degrees, from the initials. */
    readonly "--avatar-h"?: number;
    /** A label's own colour, for its dot. */
    readonly "--label-colour"?: string;
  }
}
