# Sign in with GitHub: intent

The owner asked for an in-app **Sign in with GitHub**, so people no longer
need the GitHub CLI (`gh`) or a personal token to use the GitHub Spaces, the
updater and Copilot chat.

Owner decisions:

- A GitHub **OAuth App** (not a GitHub App), client ID
  `Ov23lihtCHEoDujzEB6y`, registered callback `http://127.0.0.1:31415/callback`.
  For OAuth Apps with a loopback callback GitHub accepts any port, so the app
  listens on a free one.
- Scopes `repo read:org` (gh's defaults without `gist`).
- The client secret ships inside release builds, as GitHub Desktop does. It is
  never in the repository: release packaging reads it from the login Keychain
  (`subspace-github-oauth` / `client-secret`) and a stable release fails
  without it. Builds without it use the device flow.
- Keep `gh` as a fallback. Precedence becomes environment, config file,
  signed-in account, then `gh auth token` per account.

The design follows Zed's sign-in (loopback listener, `open_url`, activate the
window on return, a credentials provider with a development store and a test
fake), adapted to GitHub's OAuth App flow with PKCE.

## Follow-up: one sign-in on Account

The first delivery put **GitHub accounts**, the account select and the token
on every page that uses GitHub (PRs, Actions, Copilot Agents and Web
Spaces), so the same controls appeared four times and it was unclear where
GitHub was set up. The owner asked for GitHub to be signed in once, on
**Settings › Application › Account**, with every Space following it:

- Account gains a **GitHub** section: the accounts with **Sign in with
  GitHub** and **Sign out**, the active account, and the token under an
  **Advanced** disclosure.
- Each page that uses GitHub shows one line: the active account and a way
  to Account. Favourite repositories stay where they are.
- A build without an OAuth App lists the `gh` accounts, says how to add one
  and offers no sign-in.
