/** The mock's document templates, and who may see and change them. */
import { documentTemplates } from "@/mocks/fixtures/document-templates.ts";
import {
  canManageProject,
  readableProject,
  signedInPerson,
} from "@/mocks/scope.ts";
import { onMockReset } from "@/mocks/state.ts";

import type { DocumentTemplate } from "@/integrations/documents/types.ts";
import type { Project } from "@/integrations/projects/types.ts";
import type { FixtureTemplate } from "@/mocks/fixtures/document-templates.ts";

let templates: readonly FixtureTemplate[] = documentTemplates;

onMockReset(() => {
  templates = documentTemplates;
});

/** Whether the persona may change the templates of a project, or without one the organisation's. */
export function canManageTemplates(project: Project | undefined) {
  if (project) return !project.archived && canManageProject(project);

  return signedInPerson().isAdmin;
}

/** A template as the API shows it to the persona, or undefined when they may not see it. */
function shown(template: FixtureTemplate): DocumentTemplate | undefined {
  const { home, archivedAt } = template;

  const project =
    home.kind === "project" ? readableProject(home.projectId) : undefined;

  if (home.kind === "project" && !project) return;

  const canManage = canManageTemplates(project);

  return archivedAt === null || canManage
    ? { ...template, canManage }
    : undefined;
}

const orderKey = ({ title, id }: DocumentTemplate) =>
  `${title.toLowerCase()}:${id}`;

/** Every template that the persona may see, by title. */
export function shownTemplates() {
  return templates
    .flatMap((template) => shown(template) ?? [])
    .toSorted((left, right) => (orderKey(left) < orderKey(right) ? -1 : 1));
}

export function shownTemplate(id: string) {
  return shownTemplates().find((template) => template.id === id);
}

/** The active template that a new document in this project copies. */
export function templateFor(id: unknown, project: Project) {
  const template = typeof id === "string" ? shownTemplate(id) : undefined;

  return template?.archivedAt === null &&
    (template.home.kind === "organisation" ||
      template.home.projectId === project.id)
    ? template
    : undefined;
}

/** Keeps a template, new or changed, as a write of someone else does too. */
export function keepTemplate(template: FixtureTemplate) {
  templates = [...templates.filter(({ id }) => id !== template.id), template];
}
