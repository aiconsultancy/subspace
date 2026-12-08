# Sign in with GitHub: delivery

## Checks

- Unit tests: PKCE (RFC 7636 example), `state` and callback parsing, the
  authorize URL, token answers and scopes, device polling decisions
  (`interval`, `slow_down`, expiry, denial, `device_flow_disabled`),
  loopback-only fixture overrides, the signed-in store (case, replacement,
  expiry only for the rejected token, removal, owner-only files), account
  merging and sources, precedence (environment, config, signed in, gh), a 401
  on a signed-in token, the updater's order, and chat's sign-in offers.
- Integration (`framework/services/github-auth/tests/flow.rs`, a fake GitHub
  on loopback): the browser flow end to end with PKCE checked at the token
  endpoint, a forged `state` refused before any exchange, the time limit,
  Cancel, missing scopes, and the device flow with pending polls and with
  device sign-in disabled.
- Headless UI: the shared model (sign-in, refused start, cancel, sign-out with
  revocation, status per phase); Settings' GitHub accounts (signing in lists
  the account without Save, each state's controls and Cancel, Sign out); chat
  offering the in-app sign-in and reconnecting after it; the gallery card.
- Scripts: `scripts/test-github-test-server.py` (the fixture's authorize,
  token, device and revoke endpoints), `test-capture.sh`
  (`SUBSPACE_GITHUB_OAUTH_URL`, `CAPTURE_NO_GH`), `test-release-macos.sh` and
  `test-package-products.sh` with a stubbed `security` (keychain read, the
  variable winning, a stable release refused without the secret, the secret
  reaching only the build and never printed, a build without it refused).

## Evidence

Captured with `make capture` (Cupertino Dark, fixture GitHub and gh accounts
`octo-dev`, `octo-dev_acme`; the fixture signs in as `mona`). Capture builds
have no client secret, so they use the device flow against the fixture.

![Before: Settings › Spaces › PRs with only the gh account select](evidence/before-settings-prs.png)

![After: GitHub accounts lists the gh accounts with Sign in with GitHub](evidence/after-gh-accounts.png)

![After, without gh: no accounts yet](evidence/after-no-accounts.png)

![After: a sign-in waiting for the device code, with Copy code, Open GitHub and Cancel](evidence/after-device-code.png)

![After: signed in as the fixture account, with Sign out; no Save needed](evidence/after-signed-in.png)

![After: a signed-in account listed with the gh accounts](evidence/after-signed-in-with-gh.png)

![Component gallery: every state of github_sign_in::status, including Continue in your browser](evidence/gallery-sign-in-states.png)

The browser state is shown through the gallery: a capture must not open the
real browser.

## Not verified against real GitHub

- The browser flow with the real client secret, and that GitHub accepts a
  `redirect_uri` port other than the registered 31415 for this app.
- That the granted `scope` comes back as `repo,read:org`.
- Whether Copilot (the SDK's `with_github_token`) and the Copilot agent
  session API accept a third-party OAuth App token. If not, chat and session
  logs still need gh's token for that account.
- Device flow is disabled on the app today; GitHub answers
  `device_flow_disabled`, which the UI explains.
- Revocation (`DELETE /applications/{client_id}/grant`).

## Follow-up: one sign-in on Account

### Checks

- Framework (`subspace-shell`): `view/github_credentials/tests.rs` (every
  Space and the extension show the line with the active account, Go to
  Account opens Account, which holds the one draft; choosing an account on
  Account shows on every Space before Save; clear and replace stay in the
  draft), `sign_in_tests.rs` (sign-in states on Account; the no-OAuth build
  has no sign-in on Account or on the Space line), `connection_tests.rs`
  (form labels and order, Account listed without an account provider,
  Advanced closed with no saved token and opening on click, a turned-off
  Space still reaching Account).
- Desktop (`subspace`): `settings_tests.rs` checks that PRs, Actions,
  Copilot Agents (with `copilot`) and the Web Spaces page are the ones that
  take GitHub from Account.

### Evidence

Captured with `make capture` in Twilight Two, 1440 × 900, fixture `gh`
accounts `octo-dev` and `octo-dev_acme`; the fixture signs in as `mona`.
The before images are from an `origin/main` build of the same day; that
build lists no Account page, as capture builds have no app account.

![Before: Settings › Space › PRs with the full GitHub accounts block](evidence/before-account-settings-prs.png)

![After: Settings › Space › PRs with one GitHub account line and Go to Account; favourite repositories unchanged](evidence/after-account-settings-prs.png)

![Before: Settings › Web Spaces with the full accounts, account and token block](evidence/before-account-web-spaces.png)

![After: Settings › Web Spaces with the one GitHub account line](evidence/after-account-web-spaces.png)

![After: Go to Account opens Application › Account, with the GitHub section and gh accounts](evidence/after-account-gh-accounts.png)

![After integration with current main: GitHub in Application › Account](evidence/after-account-current.png)

![PRs settings before and after the Account link](evidence/account-review.png)

![After: Advanced open, with the GitHub token field and its note](evidence/after-account-advanced.png)

![After: signed in as the fixture account with Sign out, no Save needed](evidence/after-account-signed-in.png)

![After, without gh: no accounts yet, with Sign in with GitHub](evidence/after-account-signed-out.png)

![After, without gh: the PRs line says No account chosen](evidence/after-account-settings-prs-no-account.png)

![After, no OAuth App (SUBSPACE_GITHUB_OAUTH_CLIENT_ID= make capture): gh accounts, how to add one, no sign-in button](evidence/after-account-no-oauth-app.png)
