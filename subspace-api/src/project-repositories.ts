import { Schema } from "effect";
import type { RepositoryMapping } from "./stores/github-read-settings/contract";

export const Repo = Schema.String.check(
  Schema.isPattern(/^[A-Za-z0-9-]{1,39}\/[A-Za-z0-9_.-]{1,100}$/u),
);
const isRepo = Schema.is(Repo);

export type PullRequestReference = { repository: string; number: number };

export function parsePullRequestReference(reference: string): PullRequestReference | null {
  const [repository, number, extra] = reference.split("#");
  return repository &&
    number &&
    extra === undefined &&
    isRepo(repository) &&
    /^[1-9]\d*$/u.test(number)
    ? { repository: repository.toLowerCase(), number: Number(number) }
    : null;
}

export const ProjectRepository = Schema.Struct({
  repository: Repo,
  githubRepositoryId: Schema.Null,
  url: Schema.String,
  archived: Schema.Null,
  fleetCheckoutEnabled: Schema.Boolean,
});

export function repositoryItems(repositories: readonly RepositoryMapping[]) {
  return repositories.map(({ repository, fleetCheckoutEnabled }) => ({
    repository,
    githubRepositoryId: null,
    url: `https://github.com/${repository}`,
    archived: null,
    fleetCheckoutEnabled,
  }));
}
