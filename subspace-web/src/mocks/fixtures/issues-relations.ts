/** Relations between issues, stored once from one side. */
import { webRelationSeeds } from "./web/issues.ts";

export interface RelationSeed {
  readonly from: string;
  readonly kind: "blocks" | "relatedTo" | "duplicateOf";
  readonly to: string;
}

export const relationSeeds: readonly RelationSeed[] = [
  { from: "PLAT-12", kind: "blocks", to: "PLAT-31" },
  { from: "PLAT-31", kind: "relatedTo", to: "PLAT-20" },
  { from: "PLAT-31", kind: "blocks", to: "PLAT-5" },
  { from: "PLAT-16", kind: "duplicateOf", to: "PLAT-4" },
  ...webRelationSeeds,
];
