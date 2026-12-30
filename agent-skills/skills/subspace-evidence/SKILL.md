---
name: subspace-evidence
description: Record evidence for a change from start to finish - check the capture tools first, take fixture-only screenshots of the desktop app, web app or iOS app, make Capn review cards, embed them in the pull request at commit-pinned URLs, and put the same cards on the Subspace issue as its single evidence entry for that pull request with the subspace_evidence.mjs helper. Use before raising or updating a pull request with visual changes, when asked for screenshots, Capn cards or evidence, or before completing an issue that needs evidence.
---

# Subspace evidence

This skill covers the whole path in one place:

1. check the tools with the helper's preflight;
2. take fixture captures;
3. make Capn cards;
4. embed them in the pull request at commit-pinned URLs;
5. post the same cards as the issue's single evidence entry for that pull
   request.

The tracker skill's Evidence part says what evidence is and the rule of one
set of evidence; this skill is how to produce it.

## The helper

`subspace_evidence.mjs` runs on Node.js 22 or later and signs in as the
person, like the other Subspace helpers. Run the copy that fits:

- **Subspace plugin**: `node "<plugin>/bin/subspace_evidence.mjs" …`, where
  `<plugin>` is two folders above this skill's folder (this file is
  `<plugin>/skills/subspace-evidence/SKILL.md`); in Claude Code it is
  `${CLAUDE_PLUGIN_ROOT}`.
- **Skills installer**: `node ~/.subspace/bin/subspace_evidence.mjs …`
  (`node "$HOME\.subspace\bin\subspace_evidence.mjs" …` in PowerShell).
- **Deployment repository** (one with `agent-kit/agent.json`):
  `node agent-kit/bin/subspace_evidence.mjs --config agent-kit/agent.json …`
  from its root.

Below, `evidence` stands for that command. A fleet's own agents have no
helper: they follow the tracker skill's Evidence part for the fleet route.

## Rules

- **Fixture data only.** Never capture real hosts, people, accounts, tokens
  or customer data. Check every capture and card before it leaves this
  computer.
- **No silent installs.** The preflight prints install commands; it never
  runs them. Ask the person before running any install command, and run
  only the ones they agree to.
- **One set of evidence.** The pull request and its issue show the same
  cards. Each pull request has one evidence entry on its issue, updated in
  place when the head moves. Never attach the files to the issue's
  attachments or images as well, or paste them into a comment or the
  description.

## 1. Preflight

Run the preflight, `subspace_evidence.mjs doctor`, before anything else,
naming each capture you are about to take:

```sh
evidence doctor --capture desktop
evidence doctor --capture web --capture ios
```

It checks Node.js 22 or later, git and uv, and for each capture that
operating system's prerequisites: `Xvfb`, `xvfb-run`, `dbus-run-session`,
`xauth` and a Vulkan driver manifest for desktop captures on Linux,
Playwright's Chromium for web captures, and Xcode for iOS captures. The
Vulkan check finds a driver's JSON manifest where the Vulkan loader looks
(`/usr/share/vulkan/icd.d`, `/etc/vulkan/icd.d`, the XDG folders, or
`VK_DRIVER_FILES`); it cannot tell whether the driver works, so a capture
can still fail to start its renderer. On Debian and Ubuntu the advice is
`sudo apt-get install libvulkan1 mesa-vulkan-drivers`, whose lavapipe
driver gives software Vulkan without a GPU. For each missing tool it prints the
exact install command for this operating system, such as `brew install uv`
on macOS, `curl -LsSf https://astral.sh/uv/install.sh | sh` on Linux or
`winget install astral-sh.uv` on Windows. It exits non-zero while anything
required is missing. Show the person what is missing and the commands,
ask, and run `doctor` again after any install.

Captures run on macOS and Linux. Desktop capture does not run on Windows
yet (SUB-155), and iOS capture needs macOS: say so rather than working
round it. Capn and the helper run on Windows too.

## 2. Take fixture captures

In the Subspace repository each app has a fixture-only capture. In another
repository, use its own fixture capture and keep the same rules.

In the Subspace repository every capture shows the **shared sample data**:
the mock data in `subspace-web/src/mocks/`, which the public web demo also
shows. Never make up data for one capture. Pick a record from
`subspace-web/docs/sample-data.md`, and when the screen needs something the
data lacks, add it there in the same pull request. Use an app's own test
fixture only for a state the shared data cannot hold, such as a failure or an
empty account, or for the iOS app, which cannot show it yet, and say so in the
pull request.

- **Desktop app**: from `subspace-desktop/`, run `make capture` (which runs
  `scripts/capture.sh`), for example
  `make capture CAPTURE_SAMPLE_DATA=1 OUT=dist/capture STEPS='wait:8000;shot:main'`.
  It starts the app with fictional accounts against loopback fixture APIs, and
  `CAPTURE_SAMPLE_DATA=1` makes the Subspace API one serve the shared sample
  data; on Linux it uses a private Xvfb display and D-Bus session. Follow
  `subspace-desktop/docs/capture.md` and the desktop's UI change evidence
  rules for states, themes and sizes.
- **Web app**: from `subspace-web/`, start mock mode with
  `mise run dev:mock`, which serves the API from the browser with the shared
  sample data and starts the page's clock at the data's own time, then capture
  with Playwright, for example
  `pnpm exec playwright screenshot --full-page 'http://localhost:5173/?as=contributor' after.png`.
  Never point a capture at a real API.
- **iOS app**: on macOS, from `subspace-ios/`, run
  `make capture OUT=../docs/changes/<slug>/evidence/after`. It captures the
  iPhone and iPad with fixture data; follow `subspace-ios/docs/capture.md`.

Capture before and after for a change to an existing screen, in the same
theme and size.

## 3. Make Capn cards

Capn turns a capture, or a before-and-after pair, into one review card.
It runs offline. From the repository root:

```sh
uv run tools/capn/capn.py docs/changes/<slug>/evidence/review.json docs/changes/<slug>/evidence/review.png
```

Follow `tools/capn/README.md` for the spec: a plain comparison first, and
callouts only when the change is hard to see. A spec can also name the
evidence it belongs to with the optional `issue`, `pullRequest` and
`commit` keys, which Capn ignores and the helper reads. Keep the spec
beside the card so it can be made again, and open the card at the size it
will appear in the pull request.

## 4. Embed them in the pull request

Commit the reviewed cards, specs and source captures, then push. Use the
full head SHA of the pull request branch that contains those files. From
the repository root, compare `git rev-parse HEAD` with the head on GitHub
and check the exact paths and case with `git ls-tree -r --name-only HEAD`.
If the captures came from an earlier commit, check that only evidence
changed since then. Otherwise capture the current build again.

Under **Screenshots**, embed each card and link each original capture.
Replace `OWNER/REPO`, `SHA` and the example paths with the repository that
holds the files, the full head SHA and the paths from the tree. Encode
spaces as `%20`.

```markdown
![Updated navigation](https://github.com/OWNER/REPO/blob/SHA/docs/changes/navigation/evidence/review.png?raw=true)
[Source capture](https://github.com/OWNER/REPO/blob/SHA/docs/changes/navigation/evidence/after.png)
```

Use GitHub's `/blob/` URL with `?raw=true` for the image. Direct
`raw.githubusercontent.com` links can fail in private repositories. Never
paste a token, a temporary download URL or a branch name into the links.

Save the description and open the pull request in a browser with access.
Check that every card displays as an image and each source link opens the
right capture. A Markdown preview or a successful issue upload cannot
confirm this. If you cannot check the saved page, say that rendering is
unverified. After a push, refresh the links, repeat the checks and update
the same issue entry below.

## 5. Post the same cards as the issue's evidence

Put exactly the cards the pull request embeds on its issue, with the pull
request URL, its head commit and the checks you ran:

```sh
evidence add --issue NAV-12 --pr https://github.com/example/app/pull/7 \
  --commit <head sha> --spec docs/changes/<slug>/evidence/review.json \
  --note-file checks.md --image docs/changes/<slug>/evidence/review.png
evidence list --issue NAV-12
```

- `--spec` fills the title from the spec's `title` and the note from its
  `description`, and `issue`, `pullRequest` and `commit` from the optional
  keys; a flag overrides the spec. Give `--title`, `--note` or
  `--note-file`, `--pr` and `--commit` directly without a spec. Repeat
  `--image` for each card.
- Start the note with the on-behalf marker from the tracker skill, then
  the checks and their results.
- **One entry per pull request.** With `--pr`, `add` updates the issue's
  live entry for that pull request in place: it replaces the title, note
  and commit, keeps the images that are unchanged, uploads new ones and
  removes the ones this run leaves out, so the entry holds exactly what the
  pull request shows. A note or commit the run leaves out is cleared. Run
  it again whenever the head moves or the captures change. It prints
  whether it added, updated or left the entry unchanged.
- **Work with no pull request** gets one entry: run `add` without `--pr`
  and with the same title to bring it up to date in place, whatever the
  commit. Use a different title for a different piece of work.
- The helper checks every image first (PNG, JPEG, GIF or WebP, at most
  10 MiB and 4,096 px on a side; at most 12 on an entry) and uploads only
  to the entry's own routes, never the issue's images or attachments.
- **When it fails** it says why, where the entry stands, and exits
  non-zero (status 3 when the API's answer was lost). It undoes nothing:
  another run with the same keys, or another writer, may share what it
  made. A new entry keeps the screenshots that went up; on an update the
  old screenshots and text stay until every new screenshot is in. When it
  says so, run the same command again: it sends the same retry keys and
  finishes without a second copy. When an update was overtaken by another
  writer, or its edit had no answer, it says not to: read the entry with
  `list` and check the pull request's current head first, because running
  it again would update from the other writer's version and could remove
  their screenshots. Never fall back to attaching the files or pasting
  them anywhere.
- If it reports more than one entry for the same pull request, ask the
  person which to keep rather than adding another.

## Make a repository require it

A repository can require this workflow with one line in its `AGENTS.md`:

```text
Before raising a PR with visual changes, run the subspace-evidence skill's preflight and follow the skill.
```
