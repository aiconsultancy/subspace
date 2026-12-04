import type { Project } from "./types.ts";

/** Keys of the projects that a live stream may watch (readable, not archived). */
export function liveProjectKeys(projects: readonly Project[]) {
  return new Set(
    projects.flatMap((project) => (project.archived ? [] : [project.key])),
  );
}

/** Finds a project by key, ignoring case. */
export function projectByKey(projects: readonly Project[], key: string) {
  const wanted = key.toUpperCase();

  return projects.find((project) => project.key.toUpperCase() === wanted);
}
