/** The pull requests Subspace knows, as `POST /resolve` describes them. */
import { issuePullRequests } from "./issues-pull-requests.ts";

import type { PullRequestCard } from "@/integrations/refs/types.ts";

const approved = new Set([
  "marsh/tracker#36",
  "marsh/tracker#39",
  "marsh/tracker#40",
  "marsh/tracker#41",
  "marsh/tracker#42",
  "marsh/tracker#43",
  "marsh/portal#14",
  "marsh/portal#16",
  "marsh/portal#17",
  "marsh/portal#21",
  "marsh/portal#24",
]);

const linked = Object.values(issuePullRequests)
  .flatMap((pulls) => pulls ?? [])
  .map(({ repository, ...pull }): PullRequestCard => ({
    repository: repository.fullName,
    number: pull.number,
    url: pull.url,
    title: pull.title,
    authorLogin: pull.authorLogin,
    state: pull.state,
    isDraft: pull.isDraft,
    headBranch: pull.headBranch,
    baseBranch: pull.baseBranch,
    review: approved.has(`${repository.fullName}#${String(pull.number)}`)
      ? "approved"
      : null,
    githubUpdatedAt: pull.githubUpdatedAt,
    lastObservedAt: pull.lastObservedAt,
  }));

const tokenRotation: PullRequestCard = {
  repository: "marsh/tracker",
  number: 47,
  url: "https://example.com/marsh/tracker/pull/47",
  title: "Rotate agent tokens before they expire",
  authorLogin: "lynx",
  state: "open",
  isDraft: false,
  headBranch: "rotate-agent-tokens",
  baseBranch: "main",
  review: "changesRequested",
  githubUpdatedAt: "2026-12-02T09:35:00Z",
  lastObservedAt: "2026-12-02T09:36:00Z",
};

const tokenGuide: PullRequestCard = {
  ...tokenRotation,
  number: 48,
  url: "https://example.com/marsh/tracker/pull/48",
  title: "Explain how agent tokens rotate",
  isDraft: true,
  headBranch: "token-rotation-guide",
  review: null,
};

/** Its name is wider than a phone. */
const longName: PullRequestCard = {
  ...tokenRotation,
  repository: "example-organisation/customer-notification-delivery-service",
  number: 123,
  url: "https://example.com/example-organisation/customer-notification-delivery-service/pull/123",
  title: "Send each notification once",
  headBranch: "send-once",
};

export const pullRequestCards = [
  ...linked,
  tokenRotation,
  tokenGuide,
  longName,
];
