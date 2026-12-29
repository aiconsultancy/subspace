/** Custom properties that components set inline; their rules are in `theme.css`. */
export type { CSSProperties as ReactCssProperties } from "react";

declare module "react" {
  interface CSSProperties {
    /** Width of the list beside an open channel. */
    readonly "--list-width"?: string;
    /** Width of the sidebar beside a document. */
    readonly "--document-sidebar-width"?: string;
    /** The avatar hue in degrees, from the initials. */
    readonly "--avatar-h"?: number;
    /** A label's own colour, for its dot. */
    readonly "--label-colour"?: string;
    /** How deep an issue's row is nested. */
    readonly "--row-depth"?: number;
    /** The level that a nested row's connector line is for. */
    readonly "--mark-level"?: number;
  }
}
