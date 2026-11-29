# Copilot cloud tasks

The GitHub client starts cloud tasks. Core stores private references from a
local subject to those tasks. The app owns its subject kinds, prompts,
permissions and evidence. Client calls block, so run them off the UI thread.

## App-owned subject kinds

Before loading task references or starting Spaces, call
`core::copilot_agent_tasks::register_subject_kind("example-finding")`.
Registration lasts for the process and applies to every `TaskStore` handle.
It is idempotent. Names are 1-64 ASCII characters, start with a lower-case
letter, and contain only lower-case letters, digits and hyphens. The built-in
`chat` and `other` kinds need no registration. Unregistered kinds are rejected.

`client_github::copilot_agents::{Subject, StartTask, Task}` have a defaulted
kind parameter. Existing callers keep `SubjectKind::{Chat, Other}`. An app
can use `Subject<String>` or a serialisable kind enum that implements
`AsRef<str>`. The enum's serialised string must equal its `AsRef<str>` value.
The Framework defines no service-specific kinds.

```rust
use subspace_framework::client_github::copilot_agents::Subject;
use subspace_framework::core::copilot_agent_tasks::register_subject_kind;

fn subject() -> std::io::Result<Subject<String>> {
    register_subject_kind("example-finding")?;
    Ok(Subject {
        kind: "example-finding".to_owned(),
        id: "issue-7".to_owned(),
    })
}
```

Use `Client::start_copilot_agent_task_for_subject(&input, &scope, &submission)`
with `StartTask<String>` to retain this kind on the returned `Task<String>`.
When calling `validate_start` directly with `subject: None`, give the
request the type `StartTask` so Rust can choose the built-in subject kind.
The client validates the registered kind, subject ID, repository scope and
prompt before dispatch. GitHub receives no subject; it is local metadata.
`Task::with_subject` can attach an app subject to a task fetched through
`get_copilot_agent_task_detail`. Check the returned repository against the
app's allowed repositories before using that task as evidence.

## Stored references and dispatch state

`TaskStore::from_system()` uses `copilot-agent-tasks.json` beside the app's
state file. `TaskStore::new(path)` selects an explicit file. Keys retain the
`kind:id` format, for example `example-finding:issue-7`. The ID is 1-200 safe
ASCII characters. `TaskRef` stores only the repository, task ID, creation time
and monitoring flag, never prompts or credentials.

Version 1 records load with monitoring on. Writes use version 2. Existing
kind strings need no migration when the app registers them. Reads and writes
reject unregistered subjects; `all()` omits them. Writes preserve their saved
records so another handle cannot delete references before registration.
`set_monitor` changes only registered references, so a task held only under an
unregistered subject gets a new reference instead.

One `Submission` and its clones share the dispatch gate and deadline.
`was_dispatched()` is false before admission and after an unsent expiry. It
remains true after a dispatched attempt expires with `SubmissionTimeout::Unknown`.
It does not prove creation succeeded. Do not blindly retry an unknown outcome.
If GitHub confirms creation but saving the local reference fails, retain the
task and warn the user rather than resubmit it.

## GitHub reads for app-owned evidence

`Client::rest_pages(login, path, max_pages)` returns `RestPage` with raw JSON
`items` and `truncated`. It accepts 1-10 pages, REST arrays and search responses
with an `items` array. The path starts with `/` and may include an encoded
query. It is relative to the configured API base, including an enterprise API
prefix. Pagination stays on that origin and under that prefix. Each response
uses the client's body limit, request timeout and credential retry policy.

This method returns raw data. Do not pass it directly to prompts or logs.
The app must choose allowed endpoints, project only needed fields and handle
unavailable evidence and truncation. For secret-scanning reads, request
`hide_secret=true` and discard any secret fields before further processing.
Search matching, issue body tags, child lookups, bot filtering, caches and
prompt assembly belong to the app.

`Client::open_pull_requests(login, repos)` returns minimal `OpenPr` records,
grouped in `OpenPullRequests::by_repo` with lower-case repository keys.
`repo(name)` compares without regard to case. Non-empty repository lists are
validated and split within GitHub's search-query limit. Each search reads up
to 1,000 rows. An empty list reads the account's existing PR sections. Duplicate
PR numbers in one repository occur only once. Check `truncated` before treating
the result as a complete list.
