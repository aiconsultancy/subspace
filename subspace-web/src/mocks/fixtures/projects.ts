/** Sample projects: PLAT and MOB are live, LEG is archived. */
import { initiativeIds, people } from "./people.ts";

import type { Project } from "@/integrations/projects/types.ts";

function project(
  sequence: number,
  fields: Pick<Project, "key" | "name" | "initiativeId" | "status"> &
    Partial<Project>,
): Project {
  const id = `00000000-0000-4000-8000-0000000002${String(sequence).padStart(2, "0")}`;

  return {
    id,
    leadId: people.ada.id,
    leadName: people.ada.displayName,
    leadAvailable: true,
    priority: 2,
    startDate: "2026-10-01",
    targetDate: "2027-01-29",
    description: null,
    version: 1,
    createdByUserId: people.ada.id,
    archived: false,
    archivedByUserId: null,
    createdAt: "2026-10-01T09:00:00Z",
    updatedAt: "2026-12-02T09:14:00Z",
    archivedAt: null,
    defaultStateId: `00000000-0000-4000-8000-0000000003${String(sequence).padStart(2, "0")}`,
    health: "onTrack",
    estimateScale: "notUsed",
    cycleSettings: {
      enabled: false,
      lengthWeeks: 2,
      startDay: "monday",
      cyclesAhead: 1,
      carryOver: true,
    },
    requireFrontendDesignApproval: false,
    requiredHumanApprovalTypes: [],
    humanApprovalApprovers: {},
    humanApprovalRules: {},
    humanApprovalRuleModes: ["any", "all"],
    ...fields,
  };
}

export const projects: readonly Project[] = [
  project(1, {
    key: "PLAT",
    name: "Platform API",
    initiativeId: initiativeIds.platform,
    status: "started",
    requireFrontendDesignApproval: true,
    requiredHumanApprovalTypes: [
      "spec",
      "00000000-0000-4000-8000-000000000953",
    ],
    humanApprovalApprovers: { spec: people.rui.id },
    humanApprovalRules: {
      design: {
        mode: "any",
        approvers: [people.ada.id, people.rui.id],
        ruleVersion: "00000000-0000-4000-8000-000000000981",
      },
    },
    description:
      "The public API for issues, decisions and documents: sessions, live updates and billing exports. Token rotation is on PLAT-12.",
  }),
  project(2, {
    key: "MOB",
    name: "Mobile app",
    initiativeId: initiativeIds.mobile,
    status: "planned",
    health: "atRisk",
    leadId: people.rui.id,
    leadName: people.rui.displayName,
  }),
  project(3, {
    key: "LEG",
    name: "Legacy importer",
    initiativeId: initiativeIds.platform,
    status: "completed",
    description: "Retired. Imports now run through the Platform API.",
    priority: 0,
    archived: true,
    archivedAt: "2026-11-20T16:00:00Z",
    archivedByUserId: people.ada.id,
    health: null,
  }),
];
