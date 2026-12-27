/**
 * A project's own files: one sample file each on PLAT and WEB, and files
 * added in this session. Listed newest first, optionally by uploader; read by id or by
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
import { octoberMessages } from "@/mocks/fixtures/web/support-messages.ts";
import { mockRoute, pageResponse, problem } from "@/mocks/http.ts";
import {
  canEditProject,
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
const portalSampleId = "00000000-0000-4000-8000-00000000fa02";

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
        createdAt: "2026-10-12T09:00:00.000Z",
        uploadedBy: personOf(people.ada),
      },
      sampleMarkdown,
    ),
    stored(
      "WEB",
      portalSampleId,
      {
        fileName: "support-messages-october.md",
        contentType: "text/markdown",
        createdAt: "2026-11-02T10:15:00.000Z",
        uploadedBy: personOf(people.joe),
      },
      octoberMessages,
    ),
  ];
}

let files = seeded();

/** Deleted files keep their project, so deleting again answers false only there. */
let deleted: readonly StoredFile[] = [];

onMockReset(() => {
  files = seeded();
  deleted = [];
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

function fileIn(
  project: Project,
  reference: string,
  among: readonly StoredFile[],
) {
  const wanted = reference.toLowerCase();

  return among.find(
    (file) =>
      file.projectKey === project.key &&
      (file.attachment.id === wanted ||
        file.attachment.reference === reference),
  );
}

const forbidden = () =>
  problem(403, "Contributing to this project requires Contributor access.");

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

      if (!canEditProject(project)) return forbidden();

      if (project.archived)
        return problem(
          409,
          "Unarchive the project before uploading its files.",
        );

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

      const file = fileIn(project, String(params["attachment"]), files);

      return file
        ? HttpResponse.json(listed(project, file))
        : problem(404, missingFile);
    }),
  ),
  http.get(
    "*/api/v1/projects/:reference/attachments/:attachment/content",
    mockRoute(({ params }) => {
      const project = readableProject(String(params["reference"]));

      const file =
        project && fileIn(project, String(params["attachment"]), files);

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

      const reference = String(params["attachment"]);
      const file = fileIn(project, reference, files);
      const gone = fileIn(project, reference, deleted);

      // As in the API: the file, write access, whether it is already gone, then the archive.
      if (!file && !gone) return problem(404, missingFile);

      if (!canEditProject(project)) return forbidden();

      if (!file) return HttpResponse.json(false);

      if (project.archived)
        return problem(409, "Unarchive the project before deleting its files.");

      files = files.filter((each) => each !== file);
      deleted = [...deleted, file];

      return HttpResponse.json(true);
    }),
  ),
];
