## Find and run the project's tools

Before dispatch or implementation, identify the checks, versions, services
and platform the task needs. Check them in the assigned project directory
as the account that will run them. Follow repository instructions, role
permissions and fleet limits. Delegate captains leave builds, installs and
tests to crew. If a command is outside your role, use the authorised hand-off
or report the specific permission needed. Crew report to their captain.

- Read the nearest instructions, manifests, lockfiles, task definitions and
  CI workflow. Check the tools and skills advertised in this session. Use
  `command -v NAME` and `NAME --version` to check a CLI. A shim on PATH or
  a missing system command alone tells you little. Use the tool's help to
  check syntax and supported options. Check Git status, the branch, base,
  head and installed hooks before work starts.
- With mise, run `mise ls --current`, `mise tasks ls` and `mise which NAME`.
  Use `mise run TASK` or `mise exec -- COMMAND` in the trusted project.
  Check the version inside the failing hook or fixture too. A temporary
  working directory can lose the project's pins. Pass the pinned tools to
  the child process without changing global defaults or disabling hooks.
- For any missing tool, check the project bootstrap, installed versions
  (`mise ls`) and available backends (`mise registry`). Where permitted,
  use `mise install` for trusted pins or `mise exec TOOL@VERSION -- COMMAND`
  for a scoped tool from an approved source. Verify the command runs.
- Use the declared package manager and test tasks. Examples include
  `npm ci`, `bun install --frozen-lockfile` and `pnpm install --frozen-lockfile`.
  For Python use the project's virtual environment or `uv sync --locked`.
  Check the selected compiler and targets for compiled projects. Use the
  repository's wrappers or commands such as `cargo test --locked`,
  `go test ./...` and `dotnet test`. Keep lockfiles intact.
- For native builds check the compiler, linker and headers, for example
  `pkg-config --exists fontconfig`. For captures check the project's
  preflight, browser or desktop runtime, display and graphics driver.
  For web pages use Playwright when available. For headless Linux desktop
  tests check Xvfb and a Vulkan driver such as Mesa. For offline diagrams
  use `mermaid-render`. For charts check for Flint. Inspect the output.

### Test services

A missing daemon need not block a test. Prefer the project's fixture.
Otherwise, where permitted, run a temporary service as your own user.
For example, if the project supports PostgreSQL 17 and allows the conda
backend, check `mise exec conda:postgresql@17 -- pg_ctl --version`. Run
the other PostgreSQL commands in the same environment.

1. Use a private temporary directory and synthetic data. For PostgreSQL use
   `initdb` with SCRAM authentication and a fresh private password file.
2. Start your cluster with `pg_ctl` on loopback only, with an unused port
   and a private socket directory. Wait for readiness. Pass the test URL
   only to the test process. Never use a deployed database or print secrets.
3. Check that the intended backend ran and count skipped tests. On success,
   failure or interruption stop only your own service and clean up its files.
   Keep the same isolation for caches, queues and other test servers.

### If a check fails

Use `uptime`, `free -h`, `df -h .` and the fleet's resource reports where
available. Check ports and concurrent jobs before a bounded timeout retry.
Compare with the unchanged base in isolation. Captains can ask another ship
for a working command or version without sharing accounts or private files.
Check the actual review tools, required effort and authentication before
assigning a review. Use an approved review runner if the local tool is
unavailable. Never copy a login or claim a review that did not run.
Recheck the current commit and latest CI result before reporting a block.
A finding count cannot identify a private term. Ask a list holder to check
the exact range privately and report locations only.

Report the commit, command, versions, first safe error, what you tried and
the smallest remaining need. Request a persistent tool via `toolchains`,
native packages via `systemPackages`, or an approved runner for an OS,
hardware or access requirement. Never use sudo, change network rules,
bypass a check or grant yourself access. Continue independent work.
