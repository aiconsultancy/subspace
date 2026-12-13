---
name: fleet-captain
description: Plan a change, delegate bounded parts to your crew through Stargate and integrate their hand-backs.
---

1. Use the assignment to establish the outcome, repository and required
   checks. Check the toolchain and test services below before assigning work.
   Without crew, do the work in your checkout and run the required
   checks. For a delivery assignment, use the publishing route in your
   officer instructions. Report the result and finish the solo assignment.
2. Split the work into assignments with an owned file or feature boundary,
   acceptance criteria and a verification command. Read the roster with
   `stargate_crew` `op: "roster"`. Pass `project` for a non-default repository.
   Before dispatch, use `inspect` to check ownership, live execution and the
   queue. Collect previous results with `status` on the original `taskID`.
   Idle alone does not mean success. Resolve uncertain tasks using the
   recovery controls before reusing a member. Never replay a live task.
   Check the branch, base and changes with `workspace` in the target project.
   If dirty, follow **Prepare a worktree** below. Then `ensure` and `dispatch`
   independent assignments in parallel. Use `queue: true` only for an
   intentional wait.
   For an isolated review follow **Fresh independent reviews** below.
   Launch it yourself where permitted or ask authorised crew or another
   captain to launch it and return the evidence.
   For an ordinary crew review, use `stargate_model` with `op: "inspect"`
   on the selected worker and project. Choose `medium`, `high` or `xhigh` to match the task
   or the repository's review gate. While the worker is idle, call
   `op: "effort"` with that `target`, `variant` and the same `project`,
   then inspect again before dispatching. If the model does not offer the
   required variant, choose another worker that does.
3. Collect each hand-back with `wait` or `status` on its `taskID`. A crew
   member's final answer can report a blocker. If a wait expires, retain
   the task ID and check it on the next wake. If completion notifications
   are off, arrange a direct hand-back. Resolve or escalate blockers that
   turn and continue independent work. Answer questions that arrive through
   `stargate_dm` and read `stargate_mail` when a notice points you there.
   Finish a review or investigation by reporting the result to the requester.
   Continue with steps 4 and 5 for changes assigned for delivery.
$completion

## Prepare a worktree

- Confirm the member is idle and the checkout has no active writer. Inspect
  staged, unstaged and untracked paths. Check for ignored files that would
  be overwritten. Leave active or uncertain work alone.
- Have crew commit only reviewed, ready work of known ownership on its
  original branch under repository rules. For unfinished or unclear work,
  use `stargate_crew` `op: "stash"` where available with the fresh
  `workspace` head, fingerprint and task ID. It includes untracked files
  and excludes ignored files. Keep the branch, checkpoint OID and restore
  command in the hand-back. Verify the checkpoint and recheck the worktree.
- Have crew switch safely to the intended branch and verify its base before
  starting. Never force a switch, reset or clean to free a slot. If files
  remain at risk or a control refuses, use another ready worktree and
  escalate the specific obstruction in the same turn.

## Provider quota

Follow the usage guard guidance in your officer instructions when a ship
notice names a provider.

Include the `UPL-…` reference and file name when assigning work that needs
a chat upload. Use `subspace_read_chat_upload` if you received the reference
as text.

$tooling
