/** Test support: the documents of issues, on the stack that the other document tests use. */
import { expect } from "bun:test";
import {
  documentsStack,
  type Caller,
  type Engine,
  type Named,
  type Problem,
  type Versioned,
} from "./documents-stack";

/** The built-in types, whose IDs clients may store. They must never change. */
export const systemTypes = {
  spec: ["997e8a4c-dc4a-4c22-8f9a-fc39b67ea9db", "system:specification", "Specification"],
  requirements: ["36f09899-011f-42e9-93ee-3374b4348083", "system:requirements", "Requirements"],
  design: ["3b61358d-3406-430e-a465-3777605abe2b", "system:design", "Design"],
  general: ["c9832b23-ba31-4b27-b9c1-e7cd371e45f6", "system:general", "General"],
} as const;
export const general = systemTypes.general[0];

export type IssueDoc = Versioned & {
  issueId: string;
  reference: string;
  title: string;
  body: string;
  revisionId: string;
  revisionNumber: number;
  lastSavedAt: string;
  createdAt: string;
  archived: boolean;
};
export type SavedIssueDoc = { document: IssueDoc; outcome: string };
export type Listed<T> = { items: T[]; nextCursor: string | null };
export type Issue = Versioned & { identifier: string };

export async function issueDocumentsStack(engine: Engine) {
  const stack = await documentsStack(engine);
  let keys = 0;
  const issueDocuments = (issue: string) => `/issues/${issue}/issue-documents`;
  return {
    ...stack,
    path: ({ id, issueId }: Pick<IssueDoc, "id" | "issueId">) => `${issueDocuments(issueId)}/${id}`,
    list: issueDocuments,
    /** A project with one issue in it. */
    async issue(initiative: Named | null, leadId?: string) {
      const project = await stack.project(`I${++keys}`, initiative?.id ?? null, leadId);
      const input = { title: "Plan", summary: "Plan the voyage", projectId: project.id };
      const issue = await stack.post<Issue>("/issues", input, stack.admin, 201);
      return { project, issue };
    },
    async add(issue: Versioned, input: object = {}, by = stack.admin) {
      const body = { title: "Passage plan", body: "One", systemTypeId: general, ...input };
      const saved = await stack.post<SavedIssueDoc>(issueDocuments(issue.id), body, by, 201);
      expect(saved.outcome).toBe("created");
      return saved.document;
    },
    async change(doc: IssueDoc, input: object, by?: Caller) {
      const path = `${issueDocuments(doc.issueId)}/${doc.id}`;
      return stack.put<SavedIssueDoc>(path, { version: doc.version, ...input }, by);
    },
    /** The status, detail and named fields of a refusal. */
    async refusal(status: number, path: string, method = "GET", body?: unknown, by?: Caller) {
      const problem = await stack.call<Problem>(status, path, by, method, body);
      return {
        detail: problem.detail,
        fields: Object.keys(problem.errors ?? {}),
        currentVersion: problem.currentVersion ?? null,
      };
    },
  };
}
export type IssueDocumentsStack = Awaited<ReturnType<typeof issueDocumentsStack>>;
