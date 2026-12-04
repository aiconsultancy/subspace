/** Issue labels. Their colours are data the API stores, so they are literals here. */
import type { components } from "@/lib/api/generated/schema.d.ts";

export type FixtureLabel = components["schemas"]["Label"];

export const labels = {
  bug: {
    id: "00000000-0000-4000-8000-000000000301",
    name: "bug",
    color: "#d73a4a",
    state: "active",
  },
  docs: {
    id: "00000000-0000-4000-8000-000000000302",
    name: "documentation",
    color: "#0075ca",
    state: "active",
  },
  design: {
    id: "00000000-0000-4000-8000-000000000303",
    name: "design",
    color: "#a2eeef",
    state: "active",
  },
} as const satisfies Record<string, FixtureLabel>;
