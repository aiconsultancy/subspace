/** Sample projects: PLAT, MOB and WEB are live, LEG is archived. */
import { customTypeIds } from "./document-types.ts";
import { initiativeIds, people } from "./people.ts";
import { webId } from "./web/ids.ts";

import type { Project } from "@/integrations/projects/types.ts";

/** The version of PLAT's design reviewer rule, which its approvals' votes name. */
export const designRuleVersion = "00000000-0000-4000-8000-000000000981";

/** The versions of WEB's reviewer rules. */
export const ruleVersions = {
  webDesign: webId("approval", 1),
  webRelease: webId("approval", 2),
} as const;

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
      cyclesAhead: 2,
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
    requiredHumanApprovalTypes: ["spec", customTypeIds.handover],
    humanApprovalApprovers: { spec: people.rui.id },
    humanApprovalRules: {
      design: {
        mode: "any",
        approvers: [people.ada.id, people.rui.id],
        ruleVersion: designRuleVersion,
      },
    },
    description:
      "The public API for issues, decisions and documents: sessions, live updates and billing exports. Token rotation is on PLAT-12.",
  }),
  project(2, {
    key: "MOB",
    name: "Mobile app",
    initiativeId: initiativeIds.mobile,
    status: "started",
    health: "atRisk",
    leadId: people.rui.id,
    leadName: people.rui.displayName,
    startDate: "2026-10-26",
    targetDate: "2027-02-12",
    description:
      "Marsh on a phone, with or without a signal. People read their boards, comment and move cards on the train, and the app sends the changes when it is back online.\n\nMOB-1 is the offline work, and the field trial in January decides when it goes to everyone.",
    requiredHumanApprovalTypes: ["general"],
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
  project(4, {
    key: "WEB",
    name: "Customer portal",
    initiativeId: initiativeIds.platform,
    status: "started",
    priority: 1,
    leadId: people.joe.id,
    leadName: people.joe.displayName,
    startDate: "2026-10-12",
    targetDate: "2026-12-18",
    createdAt: "2026-10-12T08:30:00Z",
    updatedAt: "2026-12-03T14:12:00Z",
    description:
      "Customers see invoices, change their plan and follow their usage without writing to support.\n\n- **WEB-1** is billing that customers run themselves.\n- **WEB-10** shows usage, and warns people before they reach a limit.\n- **WEB-17** opens it all to every customer by 18 December.\n\nA design needs Jane or Joe, a spec needs Rui, and a release plan needs Ada, Rui and Jane.",
    estimateScale: "fibonacci",
    cycleSettings: {
      enabled: true,
      lengthWeeks: 2,
      startDay: "monday",
      cyclesAhead: 1,
      carryOver: true,
    },
    requiredHumanApprovalTypes: ["design", "spec", customTypeIds.releasePlan],
    humanApprovalApprovers: { spec: people.rui.id },
    humanApprovalRules: {
      design: {
        mode: "any",
        approvers: [people.jane.id, people.joe.id],
        ruleVersion: ruleVersions.webDesign,
      },
      [customTypeIds.releasePlan]: {
        mode: "all",
        approvers: [people.ada.id, people.rui.id, people.jane.id],
        ruleVersion: ruleVersions.webRelease,
      },
    },
  }),
];
