import { HttpResponse, http } from "msw";

import { documentContentLimit } from "@/integrations/documents/types.ts";
import { isRecord } from "@/lib/is-record.ts";
import { mockRoute, problem } from "@/mocks/http.ts";

import {
  appendRevision,
  drafts,
  resolveTarget,
  savedTitle,
} from "./documents-store.ts";

import { needsReview } from "./document-reviews-store.ts";

import type { Draft, Params, Target } from "./documents-store.ts";

const path = "*/api/v1/projects/:project/document-drafts/:kind/:documentId";

function stale(currentVersion: number) {
  return problem(409, "The draft no longer matches the current revision.", {
    currentVersion,
  });
}

function read({ latestRevision }: Target, draft: Draft | undefined) {
  return HttpResponse.json({ latestRevision, draft: draft ?? null });
}

function save(
  { key, latestRevision }: Target,
  draft: Draft | undefined,
  input: Record<string, unknown>,
) {
  const { content, baseRevision } = input;
  const title = savedTitle(input["title"]);

  if (
    title === null ||
    typeof content !== "string" ||
    content.length > documentContentLimit ||
    content.includes("\0")
  )
    return problem(400, "Invalid draft.");

  if (baseRevision !== (draft?.baseRevision ?? latestRevision))
    return stale(latestRevision);

  const saved = {
    title,
    content,
    baseRevision,
    token: crypto.randomUUID(),
  };

  drafts.set(key, saved);

  return HttpResponse.json({ latestRevision, draft: saved });
}

function discard(key: string, latestRevision: number) {
  drafts.delete(key);

  return HttpResponse.json({ latestRevision, draft: null });
}

function publish(
  target: Target,
  draft: Draft | undefined,
  documentVersion: unknown,
) {
  if (
    !target.record &&
    documentVersion !== undefined &&
    documentVersion !== target.current.version
  )
    return problem(409, "The document version is stale.", {
      currentVersion: target.current.version,
    });

  if (draft?.baseRevision !== target.latestRevision)
    return stale(target.latestRevision);

  if (!target.record && needsReview(target.current.id))
    return problem(409, "Save a shared draft for review before publishing.");

  return discard(target.key, appendRevision(target, draft));
}

function route(action: "read" | "save" | "publish" | "discard") {
  return mockRoute<Params>(async ({ params, request }) => {
    const input: unknown =
      action === "read" ? {} : await request.json().catch(() => null);

    const target = resolveTarget(params);

    if (!target) return problem(404, "Document unavailable for editing.");

    const draft = drafts.get(target.key);

    if (action === "read") return read(target, draft);

    if (!isRecord(input)) return problem(400, "Invalid draft.");

    if (input["token"] !== draft?.token || (!draft && action !== "save"))
      return problem(
        409,
        "The draft changed. Reload it before editing again.",
        { currentVersion: target.latestRevision },
      );

    if (action === "save") return save(target, draft, input);

    if (action === "publish")
      return publish(target, draft, input["documentVersion"]);

    return discard(target.key, target.latestRevision);
  });
}

export const handlers = [
  http.get(path, route("read")),
  http.put(path, route("save")),
  http.post(`${path}/publish`, route("publish")),
  http.post(`${path}/discard`, route("discard")),
];
