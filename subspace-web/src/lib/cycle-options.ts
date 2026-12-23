import type { Project } from "@/integrations/projects/types.ts";

// The API takes a weekday, never a local date. It computes the boundaries in UTC.
export const startDays: readonly Project["cycleSettings"]["startDay"][] = [
  "monday",
  "tuesday",
  "wednesday",
  "thursday",
  "friday",
  "saturday",
  "sunday",
];

export const cycleLengths = [1, 2, 3, 4, 5, 6, 7, 8];
export const cyclesAhead = [1, 2, 3, 4];

export const cycleFields = {
  enabled: "enabled",
  startDay: "startDay",
  lengthWeeks: "lengthWeeks",
  cyclesAhead: "cyclesAhead",
  carryOver: "carryOver",
} as const satisfies { [Key in keyof Project["cycleSettings"]]: Key };

export const cycleFieldKeys = Object.values(cycleFields);
