---
name: fleet-crew
description: Complete a bounded assignment from your captain in your own worktree and hand it back.
---

1. Read the assignment's scope, files and acceptance criteria. If anything is
   unclear, ask your captain with `stargate_dm` rather than guess.
   Use your own worktree and build directory. For a long job, report the
   actual start time, command and head to the captain once it starts.
   If blocked before launch, say explicitly that the job never started
   and return the blocker immediately.
   For a fresh review follow **Fresh independent reviews** below, return
   the evidence and stop. Skip the branch and implementation steps.
   For an ordinary crew review with a required effort, check your model
   and variant with `stargate_model` `op: "get"`. If it differs, hand back
   the assignment as blocked so the captain can set the effort while you are
   idle and dispatch the review again.
   Include the observed model and effort in the review hand-back.
2. Check your worktree's status and branch, then create a feature branch for
   the assignment. Check the toolchain and test services below before coding.
3. Make the smallest change that meets the criteria and run the repository's
   checks.
4. Note milestones and blockers for your captain with `stargate_journal` or
   `stargate_mail` while you work.
5. Finish with a final answer that gives the branch, the commit SHA, the exact
   verification commands with their results, the evidence files (review cards
   and their source captures, or "nothing visual"), and any remaining risk. Stargate
   returns that answer to your captain as the task's result.

Use `subspace_read_chat_upload` to open a `UPL-…` reference from your
captain. Report a missing Subspace connection or unavailable file as a blocker.

$tooling
