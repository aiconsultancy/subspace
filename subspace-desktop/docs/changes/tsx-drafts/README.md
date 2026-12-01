# TSX Spaces developer mode

Back to the [change records](../README.md).

## Intent

A person should be able to write, test and run their own TSX Space as an
unsigned draft inside the app, with an agent's help, without a draft being
able to escape its folder, run native code or reach the network.

## Spec

- Settings › TSX Spaces gains **Developer mode**, off by default.
- On, the Space lists owner-only drafts in `tsx/drafts/` (app ID
  `draft.<name>`, release key `unsigned`, with their own storage and
  grants). Draft data is kept under `tsx/draft-data/`, separate from package
  data. A signed package's verified source shows read-only. **Fork to draft**
  requires the draft's default `App.tsx` entry.
- A draft is edited in GPUI Kit's code editor, tested and built with the
  `nsh` CLI and hot reloaded, with an Output inspector.
- The `tsx_read` and `tsx_write` agent tools exist only in developer mode and
  never touch packages, grants, roots or settings. Writing, testing and
  building need a person's approval in the app. Each operation stays bound
  to its preflight draft install or an explicitly named creation in the same
  batch, and rechecks Developer Mode and cancellation after acquiring its
  operation locks.
- A draft guard enforces allowed files and manifest fields. It checks
  recognised module references with the editor's syntax grammar and checks
  shader literals before the build. These diagnostics do not cover every
  TypeScript expression or dynamically composed shader and are not a sandbox
  boundary.
- nsh runs with a cleared environment under macOS's `sandbox-exec`. Where
  there is no sandbox, a draft does not run. The build and test timeout
  cleans up the process group; it does not track processes outside that
  group.
- `nsh-platform-gpui` gains its `shader` feature, with a shader draft
  template.
- The desktop architecture check lets only the TSX Space include data from
  `tsx-spaces/system-monitor` (`SHARED_DATA_EXEMPTIONS`), so the system
  monitor template and tool examples share the package's source files.

## Delivery

TSX Space tests cover the guard's refusals, the sandbox profile, the fake nsh
builds and tests, the agent tools' approval and the drafts' storage. The
maintainer confirmed that the security review and approval of the
architecture-check exemption are complete.

## Tasks

- [x] Drafts, the guard and the sandbox.
- [x] The studio: source view, editor, Output and the draft actions.
- [x] The agent tools and their approval.
- [x] Security review.
- [x] Maintainer approval of the architecture-check exemption.
