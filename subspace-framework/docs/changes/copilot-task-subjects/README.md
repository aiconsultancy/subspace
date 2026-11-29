# App-owned Copilot task subjects

## Intent

A Space that starts Copilot cloud tasks for its own items, such as alerts or
issues, should be able to link each task back to the item it was started
for, without the Framework knowing that Space's kinds.

## Spec

- `core::copilot_agent_tasks::register_subject_kind(name)` registers an
  app-owned kind for the process. Names are 1 to 64 ASCII characters, start
  with a lower-case letter and hold only lower-case letters, digits and
  hyphens. `chat` and `other` need no registration.
- `client_github::copilot_agents::{Subject, StartTask, Task}` take a defaulted
  kind parameter, so existing callers keep the built-in kinds.
- `Client::start_copilot_agent_task_for_subject` starts a task for a
  registered kind. GitHub receives no subject; it is local metadata.
- The GitHub client gains a bounded open pull request lookup and a shared
  REST page reader (`RestPage`).
- `docs/copilot-cloud-tasks.md` describes the interface.

## Delivery

Client and core tests cover registration, validation, the defaulted kind and
the store's version 2 records. No Space in this repository registers a kind.

## Tasks

- [x] Subject kinds, the store and the client entry point.
- [x] Open pull request lookup and REST pages.
- [x] Copilot cloud tasks guide.
