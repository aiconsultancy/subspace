# Copilot task queue

## Intent

A person should be able to collect several Copilot prompts for one
repository and send them as one cloud task, instead of starting one task per
prompt.

## Spec

- `core::copilot_task_queue::TaskQueue` keeps an owner-only
  `copilot-task-queue.json` beside the state file: the prompt, the
  repository, a source label, a title, the queue time and an optional subject
  key, never credentials. It holds at most `MAX_QUEUED` prompts of at most
  `MAX_PROMPT_UTF16` UTF-16 code units each.
- `combine` keeps a single prompt verbatim. For several items in one
  repository, it adds a shared goal and one section per item, writing
  repeated sections once, within the same limit.
- The Copilot Agents Space gains a Queue view: queued prompts by repository
  with checkboxes and Select all, Remove and **Send as one task…**, and a
  confirmation that shows the combined prompt before one task starts. Sent
  items leave the queue and their subjects link to the task.
- `github_copilot_agents_read` gains a read-only `queue` action.

## Delivery

Core tests cover the file, the limits and `combine`. Copilot Agents tests use
a temporary queue and a fake sender, so no test starts a real task. No Space
in this repository queues prompts yet.

## Tasks

- [x] `TaskQueue` and `combine`.
- [x] The Queue view, the confirmation and the read action.
- [x] Copilot cloud tasks guide, help and tool tables.
