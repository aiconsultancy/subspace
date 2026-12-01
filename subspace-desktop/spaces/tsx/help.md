# TSX Spaces guide

## Overview

TSX Spaces is an experimental Space type. A TSX Space is a native Space
written in TSX with [nsh](https://nsh.dev), tested and packaged with the
`nsh` toolchain, and installed as a signed `.nshpkg` package. The package
draws only the content pane; the navigator, toolbar and status bar stay
Subspace's own. TSX Spaces is in builds made with the `tsx-spaces` feature
(`make run-unreleased`) and starts off: turn it on in Settings or from
**Add a Space**.

## Before you start

- Get the package and the public root key that certified its signing key
  from someone you trust.
- Open Settings › TSX Spaces and paste the root key into **Trusted signing
  roots**, then save. No root is trusted by default.

## Main view

The navigator lists the installed packages under **Packages**, each with
its state: **Running**, **Ready**, **Needs grant** or **Error**. Select a
package to run it in the content pane. Only the selected package runs.

With **Developer mode** on, the navigator also lists your drafts under
**Drafts**, each marked **Draft · unsigned**. A draft is a TSX Space you
edit in the app. The pane has two tabs: **Panel** runs the package or
draft, and **Source** shows its files. A signed package's source is
read-only; a draft's files are edited in a code editor.

## Toolbar and filters

For a package:

- **Install package** opens a file dialog for a `.nshpkg` file.
- **Reload** reads Settings and the packages again and restarts the
  selected package.
- **Remove package** deletes the selected package, its files and its saved
  data, after you confirm. If you install it again, it asks for its
  capabilities again. In these cases only the selected file is removed,
  and the confirmation says which applies:
  - **An app under another file name.** The app's saved data and grants
    are left alone.
  - **A package whose signing key no trusted root covers**, for example
    because you removed its root from **Trusted roots**. Its saved data,
    install record and grants stay, and apply again if you reinstall a
    build signed by the same key. To delete everything, trust its root
    again first, then remove the package.
  - **A signed package refused for another reason**, such as a revoked
    key, an app ID its certificate does not cover, or a newer runtime than
    this one. The confirmation names the reason; its saved data and grants
    are left alone.
  - **A damaged or unreadable file.** No other data is touched.
- **Fork to draft**, on a package's Source tab in developer mode, copies the
  package's verified source into a new draft with an app ID of its own.
  The source must include a top-level `App.tsx`, the draft's default entry.

For a draft:

- **Save** writes the open file. Switching files saves it too.
- **Test** saves, then runs the draft's tests headless with `nsh test`. The
  host calls are stubbed by the tests themselves.
- **Run** saves, builds the draft with `nsh build` and runs it in the
  Panel tab. A build an agent starts reloads it too.
- **New draft** starts a draft from a minimal panel, the system monitor or
  a shader sample. It is also in the navigator's header.
- **Delete draft** deletes the draft's files, build output and saved data,
  after you confirm.

The **Output** panel, the inspector, shows the draft's last **Build**,
**Test** and **Runtime** output. The runtime output is the errors the
running draft reported.

## Details

The status bar shows the selected package's name, version and how many of
the capabilities it declares are granted. The content pane shows the
package, or why it is not running:

- **No TSX Spaces installed**: install a package.
- **Checking packages**: signatures are being verified.
- **This package cannot run**: a check failed, named in the message. The
  checks are the trusted root, revocations, the signature, the app ID, the
  minimum runtime, the file hashes and rollback protection.
- **Review what this package asks for**: the package declares capabilities
  and none is granted yet.
- **The package could not start**: the message says why. Use **Reload**.
- **The package stopped**: it had a fatal error. Use **Reload**.
- **This draft has not been built**: use **Run**.
- **The draft did not build**: the first lines of the error, with the whole
  output under Output › Build. Fix the file and use **Run again**.

## Actions

### Install a package

1. Trust the package's root key in Settings › TSX Spaces.
2. Select **Install package** and choose the `.nshpkg` file.
3. If the package declares capabilities, open **Configure**, allow the ones
   you want and save.

A package that fails a check is not installed and nothing from it runs.
Installing a newer build of the same app replaces the older one; an older
build is refused. A build signed by another key asks for its capabilities
again and starts with its own saved data. Packages run from their verified
JS source; bytecode in a package is never loaded.

### Grant and revoke capabilities

Settings › TSX Spaces lists each capability an installed package declares,
in plain words, with a switch. Nothing is read before you allow it and
save. A grant is bound to the app, the key that signed it and the set of
capabilities it declares: a build signed by another key, or one that asks
for more, asks again. Turning a switch off and saving stops that data when
Settings closes.

The system capabilities are read-only:

| Capability | What the package receives |
| --- | --- |
| `subspace.system.metrics` | CPU overall and per core, memory, network up and down, every second |
| `subspace.system.apps` | The ten apps using the most memory: name, memory and process count, every two seconds |
| `subspace.system.facts` | OS, kernel, architecture, machine model, CPU, GPU, memory, uptime, displays, shell name and Subspace version |

No capability gives process IDs, command lines, paths, environment
variables, the host name or the user name. Readings stay in memory, and
sampling stops while no granted TSX Space is visible.

### Build a TSX Space

1. Install `nsh`, for example with `mise use nsh`.
2. Run `nsh init my-space --template ts` and write the Space in TSX. Declare
   the host names you need under `capabilities.host` in `nsh.json`.
3. Run `nsh test` to test it headless, stubbing the host calls.
4. Create a root and a release key with `nsh keygen`, certify the release
   key with `nsh certify`, and sign the package with `nsh publish`.

The repository's `tsx-spaces/system-monitor` example and
`mise run tsx-package` do these steps with a local development key, and
put the package in a zip archive with its notice and licence.

### Work on a draft in developer mode

Developer mode runs code that nobody signed. Turn it on only to write or
review your own panels, and run only drafts you wrote or read.

1. Open Settings › TSX Spaces, turn on **Developer mode** and save. It is
   off by default.
2. Select **New draft** and choose a template, or open a package's
   **Source** tab and select **Fork to draft**.
3. Edit the files under **Source**, then select **Run**. Errors show in the
   content pane and under Output.
4. If the draft declares capabilities, allow them in Settings › TSX Spaces
   and save, as for a package. Each draft has its own grants.

Drafts live in the app's data folder, in `tsx/drafts/`, which only you can
read. A draft runs only from there: a file name with `..`, a hidden name or
a symlink is refused, and a build that uses a file outside the draft does
not run. A draft's app ID is `draft.<name>`, with saved data and grants of
its own, so it never reaches a signed package's data or grants, even when
it is a fork of one. `nsh` must be installed for **Test** and **Run**:
install it with `mise use -g github:longbridge/nsh@0.7.1`, or set `NSH` to
its path.

Turning developer mode off stops any running draft and hides the drafts
and their agent tools. The drafts stay on disk until you delete them.

### Vibe code a panel with Copilot

With developer mode on, Copilot chat, the app's MCP server and the
`subspace tsx` commands offer two tools:

- `tsx_read` reads the host API and capability list (`host_api`), the
  drafts and packages (`overview`), a draft's files, a signed package's
  verified source, and a draft's last build, test and runtime output.
- `tsx_write` creates a draft from a template or a package, writes and
  deletes its files, runs its tests and builds it. A build that passes
  reloads the draft where the app runs it.

Writing, deleting, testing and building run `nsh` on what an agent wrote,
so you approve each such batch in the app's Copilot chat, even with
approve-all on. The MCP server and the `subspace tsx` commands cannot give
that approval, even with `--yes`: from them, `tsx_write` only creates
drafts, and `tsx_read` reads them.

An agent cannot grant a capability, trust a root, turn developer mode on,
or install or remove a signed package: only you can, in Settings and in
this Space. Example prompts:

- "Read the TSX host API, then make a draft called cpu-card that shows the
  overall CPU use in large text. Test it and build it."
- "Fork the system monitor package to a draft and add a line under the CPU
  graph with the busiest core."
- "The cpu-card draft does not build. Read its output and fix it."
- "Make a shader draft whose waves follow the CPU use."

From a terminal, `subspace tsx --help` lists the same actions, for example
`subspace tsx create-draft --name cpu-card --yes --json`.

A draft is a TypeScript and TSX project only. Its `nsh.json` holds only
`name`, `id`, `version`, `build`, `minRuntime`, `entry`, `theme` and
`capabilities.host`, so no Rust crates (`rust`, `root`) or modules
(`dependencies`). Rust, Cargo, mise and package manager files
(`*.rs`, `Cargo.*`, `nsh.lock`, `mise*.toml`, `package.json`) and hidden
files are refused. Imports name `nsh`, `nsh/...` or files inside the
draft, written as strings (`import x from "./src/view"`,
`import("./src/view")`). Import and shader diagnostics recognise supported
source patterns; they are not a substitute for the sandbox.
`nsh` runs in a sandbox that reads only the
draft, nsh's own files and the system, writes only the draft's `.nsh`
folder, and has no network, Mach services or Apple events. The sandbox is
macOS's, so drafts test, build and run only on macOS.

### Draw with a shader

A TSX Space can draw with `<Shader>` from `nsh`: a WGSL function,
`fn shade(uv: vec2f) -> vec4f`, gives the colour of each point of the
view's box. It reads `nsh.time`, `nsh.size`, `nsh.scale` and the values of
its `struct Uniforms`, which the panel sets by name. The shader template
starts from one that pauses when you ask for less motion or the window is
not in use; set `paused` the same way in your own.

A shader can only colour its box, and the effect and transition shaders
can only sample their own content. It has no vertex buffers, meshes,
compute shaders or textures of its own, and it reaches nothing a
capability does not allow. nsh checks each shader before it runs: its size,
its uniforms and that it declares no bindings or resources. For charts and
drawings, use nsh's charts and Canvas 2D instead.

Write draft shaders without loops (`loop`, `while` or `for`): a loop that
does not end would stop the GPU for the whole app. Unroll it. Use one
plain string, without `${...}`, so the app can check it before the build.
These draft-source checks do not apply to signed packages.

A shader draws only while its view is in sight, and only while something
it reads changes. While the TSX Space is hidden, nothing of it draws.

## Keyboard shortcuts

The package's view is one Tab stop: Tab moves through its controls and
then back to the Space. The package handles its own keys while it has
focus.

## Settings

Settings › TSX Spaces holds **Trusted signing roots**, **Developer mode**
(off by default), a note for each installed package and, in developer
mode, each draft, and one grant switch per declared capability. Changes
apply when you save.

## Troubleshooting

- **No signing root is trusted**: add the root key in Settings and save.
- **The package was not installed** with a signature or certificate error:
  the package was signed under a root you do not trust, or it was changed.
- **The package stopped**: select **Reload**. If it stops again, report it
  to the package's author.
- **nsh is not installed** under Output › Build: install nsh with mise, or
  set `NSH` to its path, then select **Run** again.
- **Nothing ran ... needs a person to approve**: an MCP client or
  `subspace tsx` tried to write, test or build a draft. Ask Copilot chat in
  the app instead, or edit the draft yourself.
- **No Drafts section or `tsx` tools**: turn on Developer mode and save.
  Copilot chat and the MCP server list the tools from the next start;
  until then, their calls say developer mode is off.

## Limits

- Experimental, and only in builds with the `tsx-spaces` feature.
- Packages install from a local file. Installing from a URL is not
  available. Unsigned code runs only as a draft, in developer mode.
- The draft editor is a code editor without completion or type checking;
  `nsh check` in a terminal type checks a draft.
- A draft's console output is not captured; the runtime output is the
  errors it reports.
- A package draws only the content pane: no navigator rows, toolbar actions
  or inspector of its own.
- Checked on macOS. Windows and Linux are not checked.
