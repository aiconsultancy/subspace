import type { Client, Identified, SeedIssue } from "./api";
import type { projects } from "./data";

type DocumentRow = Identified & { title: string };
type IssueDocument = DocumentRow & { reference: string };
type DocumentType = Identified & { name: string; isActive: boolean };
type ProjectSpec = (typeof projects)[number];

export async function seedDocumentType(api: Client) {
  const types = await api.all<DocumentType>("/project-document-types?includeRetired=true");
  const existing = types.find(({ name }) => name.toLowerCase() === "runbook");
  if (existing) return existing.isActive ? existing.id : undefined;
  return (await api.write<DocumentType>("POST", "/project-document-types", { name: "Runbook" })).id;
}

export async function seedDocuments(
  api: Client,
  spec: ProjectSpec,
  issue: SeedIssue,
  documentTypeId: string | undefined,
): Promise<string> {
  const projectPath = `/projects/${spec.key}/documents`;
  const title = `${spec.name} rehearsal runbook`;
  const projectDocuments = await api.all<DocumentRow>(projectPath);
  if (!projectDocuments.some((document) => document.title === title)) {
    const { version } = await api.get<{ version: number }>(`${projectPath}?limit=1`);
    await api.write("POST", projectPath, {
      title,
      content: [
        "Use this runbook to prepare the Fallow Reach rehearsal and hand off the results.",
        `## Scope\n\n${spec.brief}`,
        "## Before the rehearsal\n\n- [ ] Confirm the simulator input and capture the baseline.\n- [ ] Agree on the stop and rollback conditions.",
        "## Handover\n\nRecord the replay used, the outcome and any open follow-up issues.",
      ].join("\n\n"),
      version,
      documentTypeId,
    });
  }

  const issuePath = `/issues/${issue.identifier}/documents`;
  const checklist = `Rehearsal checklist for ${issue.identifier}`;
  const existing = (await api.all<IssueDocument>(`${issuePath}?includeArchived=true`)).find(
    (document) => document.title === checklist,
  );
  if (existing) return existing.reference;
  const document = await api.write<IssueDocument>("POST", issuePath, {
    type: "spec",
    title: checklist,
    content: [
      `This checklist records what to verify for **${issue.title}** before the pilot review.`,
      `## Scope\n\n${spec.issues[0]![1]}`,
      "## Evidence to capture\n\n- [ ] Record the starting state and replay inputs.\n- [ ] Save the trace and compare it with the baseline.\n- [ ] Note the outcome and any follow-up work on the issue.",
    ].join("\n\n"),
  });
  return document.reference;
}
