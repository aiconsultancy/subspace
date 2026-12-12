/**
 * A project's own files: one sample brief on PLAT, and files added in this
 * session. Listed newest first, optionally by uploader; read by id or by
 * short reference; added and deleted as the API does it, for personas who
 * may edit the project. Their bytes are served here too.
 */
import { HttpResponse, http } from "msw";

import {
  attachmentPolicy,
  attachmentType,
} from "@/lib/files/attachment-rules.ts";
import { people, personOf } from "@/mocks/fixtures/people.ts";
import { sampleMarkdown } from "@/mocks/fixtures/files-bytes.ts";
import { mockRoute, pageResponse, problem } from "@/mocks/http.ts";
import {
  initiativeAccess,
  readableProject,
  signedInPerson,
} from "@/mocks/scope.ts";
import { onMockReset } from "@/mocks/state.ts";

import { nextId } from "./issues-store.ts";

import type {
  Project,
  ProjectAttachment,
} from "@/integrations/projects/types.ts";

interface StoredFile {
  readonly projectKey: string;
  readonly attachment: Omit<ProjectAttachment, "removal" | "projectId" | "url">;
  readonly bytes: () => Uint8Array;
}

const sampleId = "00000000-0000-4000-8000-00000000fa01";

/** The API's short reference: a prefix, then the UUID's bytes in base64url. */
export function shortReference(id: string) {
  const hex = id.replaceAll("-", "");

  const bytes = Array.from({ length: hex.length / 2 }, (_, index) =>
    String.fromCodePoint(
      Number.parseInt(hex.slice(index * 2, index * 2 + 2), 16),
    ),
  ).join("");

  return `ATT-${btoa(bytes).replaceAll("+", "-").replaceAll("/", "_").replace(/[=]+$/u, "")}`;
}

function stored(
  projectKey: string,
  id: string,
  fields: Pick<
    ProjectAttachment,
    "fileName" | "contentType" | "createdAt" | "uploadedBy"
  >,
  bytes: () => Uint8Array,
): StoredFile {
  return {
    projectKey,
    bytes,
    attachment: {
      ...fields,
      id,
      reference: shortReference(id),
      sizeBytes: bytes().length,
      // Not a real digest: the mock never checks it.
      sha256: id.replaceAll("-", "").padEnd(64, "0"),
    },
  };
}

function seeded(): StoredFile[] {
  return [
    stored(
      "PLAT",
      sampleId,
      {
        fileName: "platform-brief.md",
        contentType: "text/markdown",
        createdAt: "2026-03-02T09:00:00.000Z",
        uploadedBy: personOf(people.ada),
      },
      sampleMarkdown,
    ),
  ];
}

let files = seeded();
let deleted = new Set<string>();

onMockReset(() => {
  files = seeded();
  deleted = new Set();
});

const missingProject = "Project not found.";
const missingFile = "Project attachment not found.";

function listed(project: Project, file: StoredFile): ProjectAttachment {
  return {
    ...file.attachment,
    projectId: project.id,
    url: `/api/v1/projects/${project.id}/attachments/${file.attachment.id}/content`,
    removal: project.archived ? "archived" : "available",
  };
}

function fileIn(project: Project, reference: string) {
  const wanted = reference.toLowerCase();

  return files.find(
    (file) =>
      file.projectKey === project.key &&
      (file.attachment.id === wanted ||
        file.attachment.reference === reference),
  );
}

/** Why the persona may not change the project's files, or null: access first, then the archive. */
function writeRefusal(project: Project, whenArchived: string) {
  const access =
    project.initiativeId === null
      ? undefined
      : initiativeAccess(project.initiativeId);

  if (access?.canEditWork !== true)
    return problem(
      403,
      "Contributing to this project requires Contributor access.",
    );

  if (project.archived) return problem(409, whenArchived);

  return null;
}

export const handlers = [
  http.get(
    "*/api/v1/projects/:reference/attachments",
    mockRoute(({ params, request }) => {
      const project = readableProject(String(params["reference"]));

      if (!project) return problem(404, missingProject);

      const url = new URL(request.url);
      const uploadedBy = url.searchParams.get("uploadedBy");

      const uploader =
        uploadedBy === "me" ? signedInPerson().id : uploadedBy?.toLowerCase();

      const items = files
        .filter(
          (file) =>
            file.projectKey === project.key &&
            (uploader === undefined ||
              file.attachment.uploadedBy.userId === uploader),
        )
        .map((file) => listed(project, file))
        .toSorted((a, b) => b.createdAt.localeCompare(a.createdAt));

      return pageResponse(
        url.searchParams.get("order") === "oldest" ? items.toReversed() : items,
        url,
      );
    }),
  ),
  http.post(
    "*/api/v1/projects/:reference/attachments",
    mockRoute(async ({ params, request }) => {
      const project = readableProject(String(params["reference"]));

      if (!project) return problem(404, missingProject);

      const refusal = writeRefusal(
        project,
        "Unarchive the project before uploading its files.",
      );

      if (refusal) return refusal;

      const form = await request.formData();
      const file = form.get("file");

      if (file === null || typeof file === "string")
        return problem(400, "Choose a file to upload.");

      const bytes = new Uint8Array(await file.arrayBuffer());
      const type = attachmentType(file.name);

      if (type === undefined || file.size > attachmentPolicy.maxBytes)
        return problem(400, "This file type or size is not supported.");

      if (file.type !== type || bytes.length === 0)
        return problem(400, "The file does not match its name and media type.");

      const added = stored(
        project.key,
        nextId(),
        {
          fileName: file.name,
          contentType: type,
          createdAt: new Date().toISOString(),
          uploadedBy: personOf(signedInPerson()),
        },
        () => bytes,
      );

      files = [...files, added];

      return HttpResponse.json(listed(project, added), { status: 201 });
    }),
  ),
  http.get(
    "*/api/v1/projects/:reference/attachments/:attachment",
    mockRoute(({ params }) => {
      const project = readableProject(String(params["reference"]));

      if (!project) return problem(404, missingProject);

      const file = fileIn(project, String(params["attachment"]));

      return file
        ? HttpResponse.json(listed(project, file))
        : problem(404, missingFile);
    }),
  ),
  http.get(
    "*/api/v1/projects/:reference/attachments/:attachment/content",
    mockRoute(({ params }) => {
      const project = readableProject(String(params["reference"]));

      const file = project && fileIn(project, String(params["attachment"]));

      if (!file) return problem(404, project ? missingFile : missingProject);

      const bytes = file.bytes();

      return new HttpResponse(bytes.slice().buffer, {
        headers: {
          "Content-Type": file.attachment.contentType,
          "Content-Length": String(bytes.length),
          "Content-Disposition": `attachment; filename*=UTF-8''${encodeURIComponent(file.attachment.fileName)}`,
          "X-Content-Type-Options": "nosniff",
        },
      });
    }),
  ),
  http.delete(
    "*/api/v1/projects/:reference/attachments/:attachment",
    mockRoute(({ params }) => {
      const project = readableProject(String(params["reference"]));

      if (!project) return problem(404, missingProject);

      const refusal = writeRefusal(
        project,
        "Unarchive the project before deleting its files.",
      );

      if (refusal) return refusal;

      const reference = String(params["attachment"]);
      const file = fileIn(project, reference);

      if (!file)
        return deleted.has(reference.toLowerCase()) || deleted.has(reference)
          ? HttpResponse.json(false)
          : problem(404, missingFile);

      files = files.filter((each) => each !== file);
      deleted.add(file.attachment.id);
      deleted.add(file.attachment.reference);

      return HttpResponse.json(true);
    }),
  ),
];
