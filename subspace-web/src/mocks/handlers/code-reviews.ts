import { HttpResponse, http } from "msw";

import { isRecord } from "@/lib/is-record.ts";
import { mockRoute, problem } from "@/mocks/http.ts";
import { readableProject } from "@/mocks/scope.ts";
import { onMockReset } from "@/mocks/state.ts";

import { writable } from "./project-guard.ts";
import { saveProject } from "./project-store.ts";

import type { CodeReview } from "@/integrations/projects/types.ts";

const seed: [string, CodeReview[]][] = [
  [
    "WEB",
    [
      { name: "defect-review", models: ["opus", "sol"], instructions: null },
      {
        name: "thermo-nuclear-code-quality-review",
        models: ["opus"],
        instructions: null,
      },
      {
        name: "Plain English",
        models: ["opus"],
        instructions:
          "Read every message a person can see. Flag jargon, blame and anything that does not say what to do next.",
      },
    ],
  ],
];

const saved = new Map(seed);

onMockReset(() => {
  saved.clear();

  for (const [key, reviews] of seed) saved.set(key, reviews);
});

function isText(value: unknown, max: number): value is string {
  return (
    typeof value === "string" && value.trim() !== "" && value.length <= max
  );
}

const modelName = /^(?:opus|sol|[A-Za-z0-9][\w.-]*\/[^\s,]+)$/u;
const readyName = /^[a-z0-9]+(?:-[a-z0-9]+)*$/u;

function isReview(value: unknown): value is CodeReview {
  return (
    isRecord(value) &&
    isText(value["name"], 60) &&
    Array.isArray(value["models"]) &&
    value["models"].length > 0 &&
    value["models"].length <= 5 &&
    new Set(value["models"]).size === value["models"].length &&
    value["models"].every(
      (model) => isText(model, 100) && modelName.test(model),
    ) &&
    (value["instructions"] === null
      ? readyName.test(value["name"])
      : isText(value["instructions"], 10_000))
  );
}

type Params = Record<"reference", string>;

const path = "*/api/v1/projects/:reference/code-reviews";

export const handlers = [
  http.get<Params>(
    path,
    mockRoute(({ params }) => {
      const project = readableProject(params.reference);

      if (!project) return problem(404, "Project not found.");

      return HttpResponse.json({
        project: project.key,
        version: project.version,
        reviews: saved.get(project.key) ?? [],
      });
    }),
  ),
  http.put<Params>(
    path,
    mockRoute(async ({ request, params }) => {
      const body: unknown = await request.json();
      const reviews = isRecord(body) ? body["reviews"] : null;

      if (
        !isRecord(body) ||
        !Array.isArray(reviews) ||
        reviews.length > 20 ||
        !reviews.every((review) => isReview(review)) ||
        new Set(reviews.map(({ name }) => name)).size < reviews.length
      )
        return problem(400, "The request contains invalid fields.");

      const project = writable(params.reference, body["version"]);

      if (project instanceof Response) return project;
      saved.set(project.key, reviews);
      const { key, version } = saveProject(project, {});

      return HttpResponse.json({ project: key, version, reviews });
    }),
  ),
];
