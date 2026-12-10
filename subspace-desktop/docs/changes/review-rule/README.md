# Pull request review rule

Every pull request gets two read-only reviews by two different models, each at
medium effort or higher, before it merges. The full rule is in
[Pull request review clearance](../../../../AGENTS.md#pull-request-review-clearance).

- The first review comes from Gemini 4 Neon, GPT-6.2 Sol or Claude Opus 5.5,
  rotated so each takes an even share.
- The second review prefers another of those three, and falls back to GPT-6.1
  Terra, Claude Sonnet 5.5, Gemini 4 Hydrogen or DeepSeek V4.1 Flash only when
  neither of the other two is available.
- Reviews may come from the implementing agent, in a fresh, isolated session
  that gets only the pinned diff, files from a clean checkout or snapshot of the
  PR head, and the PR description without its **Reviews** and
  **Thermo-nuclear review** sections.
- Every review is recorded under **Reviews**, and any P0 or P1 must be fixed or
  refuted before merging.

This supersedes [the two-model clearance record](../two-model-review-clearance/README.md).
