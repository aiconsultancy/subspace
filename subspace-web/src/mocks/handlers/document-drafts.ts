import { HttpResponse, http } from "msw";

import { isRecord } from "@/lib/is-record.ts";
import {
  issueDocuments as issues,
  projectDocuments as projects,
} from "@/mocks/fixtures/documents.ts";
import { mockRoute, problem } from "@/mocks/http.ts";
import {
  canEditProject,
  readableProject,
  signedInPerson,
} from "@/mocks/scope.ts";
import { onMockReset } from "@/mocks/state.ts";

import { liveChange } from "./issues-rules.ts";
import { findIssue } from "./issues-store.ts";

import type {
  DraftState,
  ProjectRevisionDetail,
} from "@/integrations/documents/types.ts";

export const issueDocuments = [...issues];
export const projectDocuments = [...projects];
export const published = new Map<string, ProjectRevisionDetail[]>();
const drafts = new Map<string, NonNullable<DraftState["draft"]>>();

onMockReset(() => {
  issueDocuments.splice(0, issueDocuments.length, ...issues);
  projectDocuments.splice(0, projectDocuments.length, ...projects);
  published.clear();
  drafts.clear();
});

const path = "*/api/v1/projects/:project/document-drafts/:kind/:documentId";

type Params = Record<"project" | "kind" | "documentId", string>;

function validContent(content: unknown): content is string {
  return (
    typeof content === "string" &&
    content.length <= 65_536 &&
    !content.includes("\0")
  );
}

function validTitle(title: unknown): title is string {
  return (
    typeof title === "string" &&
    title.trim().length > 0 &&
    title.trim().length <= 200 &&
    !/\p{Cc}/u.test(title.trim())
  );
}

function editable(
  project: ReturnType<typeof readableProject>,
): project is NonNullable<ReturnType<typeof readableProject>> {
  return project !== undefined && !project.archived && canEditProject(project);
}

function route(action: "read" | "save" | "publish" | "discard") {
  return mockRoute<Params>(async ({ params, request }) => {
    const input: unknown =
      action === "read" ? {} : await request.json().catch(() => null);

    const project = readableProject(params.project);

    if (!editable(project))
      return problem(404, "Document unavailable for editing.");
    const id = params.documentId;

    const record =
      params.kind === "issue"
        ? issueDocuments.find((item) => item.id === id)
        : undefined;

    const issue = record && findIssue(record.issueId);

    const doc =
      params.kind === "project"
        ? projectDocuments.find(
            (item) => item.id === id && item.projectKey === project.key,
          )
        : undefined;

    const revision = record?.revisions.at(-1);
    const current = revision ?? doc;

    if (
      !current ||
      doc?.archivedAt ||
      record?.archivedAt ||
      (record && (issue?.projectKey !== project.key || issue.archivedAt))
    )
      return problem(404, "Document unavailable for editing.");

    let latestRevision =
      "number" in current ? current.number : current.revisionNumber;

    const author = signedInPerson();
    const key = [author.id, params.kind, id].join("/");
    const draft = drafts.get(key);

    if (action === "read")
      return HttpResponse.json({ latestRevision, draft: draft ?? null });

    if (!isRecord(input)) return problem(400, "Invalid draft.");
    const { token, title, content, baseRevision } = input;

    if (token !== draft?.token || (!draft && action !== "save"))
      return problem(
        409,
        "The draft changed. Reload it before editing again.",
        { currentVersion: latestRevision },
      );

    const stale = () =>
      problem(409, "The draft no longer matches the current revision.", {
        currentVersion: latestRevision,
      });

    if (action === "save") {
      if (!validTitle(title) || !validContent(content))
        return problem(400, "Invalid draft.");

      if (baseRevision !== (draft?.baseRevision ?? latestRevision))
        return stale();

      const saved = {
        title: title.trim(),
        content,
        baseRevision,
        token: crypto.randomUUID(),
      };

      drafts.set(key, saved);

      return HttpResponse.json({ latestRevision, draft: saved });
    }

    if (draft && action === "publish") {
      if (draft.baseRevision !== latestRevision) return stale();

      if (draft.title !== current.title || draft.content !== current.content) {
        latestRevision += 1;
        const text = { title: draft.title, content: draft.content };
        const createdAt = new Date().toISOString();

        if (record && issue) {
          const next = {
            ...text,
            createdAt,
            author,
            number: latestRevision,
            note: null,
          };

          issueDocuments[issueDocuments.indexOf(record)] = {
            ...record,
            revisions: [...record.revisions, next],
            approval: null,
          };
          liveChange(issue, "document.revised");
        }

        if (doc) {
          const next = {
            ...doc,
            ...text,
            revisionNumber: latestRevision,
            version: doc.version + 1,
          };

          projectDocuments[projectDocuments.indexOf(doc)] = next;
          const { projectKey: _key, ...details } = next;
          published.set(id, [
            {
              ...details,
              authorUserId: author.id,
              createdAt,
              latestRevisionNumber: latestRevision,
            },
            ...(published.get(id) ?? []),
          ]);
        }
      }
    }

    drafts.delete(key);

    return HttpResponse.json({ latestRevision, draft: null });
  });
}

export const handlers = [
  http.get(path, route("read")),
  http.put(path, route("save")),
  http.post(`${path}/publish`, route("publish")),
  http.post(`${path}/discard`, route("discard")),
];
