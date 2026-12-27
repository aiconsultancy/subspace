import { homePath } from "@/lib/auth/return-url.ts";

/** The rail's first item, My issues, is the home page. */
export { homePath } from "@/lib/auth/return-url.ts";

/** Which rail item is current for an address, or null for none. */
export function activeRailItem(
  pathname: string,
  search: Readonly<Record<string, unknown>>,
) {
  const under = (prefix: string) =>
    pathname === prefix || pathname.startsWith(`${prefix}/`);

  if (under("/inbox")) return "inbox";

  if (under("/channels")) return "channels";

  if (under(homePath)) return "myIssues";

  if (under("/issues")) return "issues";

  if (under("/trackers")) return "trackers";

  if (under("/projects")) {
    const initiative = search["initiative"];

    return pathname === "/projects" && typeof initiative === "string"
      ? `initiative:${initiative}`
      : "projects";
  }

  if (under("/decisions")) return "decisions";

  if (under("/documents")) return "documents";

  if (under("/project-evidence")) return "projectEvidence";

  if (under("/admin/people")) return "people";

  if (under("/admin/access")) return "access";

  if (under("/admin/fleet-access")) return "fleetAccess";

  if (under("/admin/fleet-activity")) return "fleetActivity";

  return null;
}
