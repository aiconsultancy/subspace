# Tear models for the hub's paging and the IRC login cache

Two [Tear](https://github.com/anomalyco/tear) model tests, run by
`mise run tear`, the pre-push hook and
[the nightly workflow](../../../../.github/workflows/tear-nightly.yml), cover the
desktop state that has broken before. Tear is pinned to the commit
`0ec1fd441f5b0ab795ccaf195c20804da3d31a1a` in `[workspace.dependencies]` and
reaches only the UI-free crates, through `[dev-dependencies]`; see
[Tear models](../../ways-of-working.md#tear-models).

## Hub list and Show more paging

`spaces/issues/crates/core/examples/tear_hub_listing.rs` drives the real
`Hub` against an in-process loopback Subspace API fixture and feeds the real
`Listing` through `sync::view`, the same snapshot the board applies. Its
actions open scopes, reload, fold and unfold groups, ask for the next page,
decline a page the hub was already reading a replaced list for, live-re-read
the list and fail reads. The rules:

- no group stays `More::Loading` once the hub is quiet;
- a `Show more` the hub declines during a reload is read once the same scope
  settles;
- a first page the hub declines is open to the next snapshot;
- every shown row was read for the list installation that is shown;
- a lost connection keeps the rows under the Offline banner, and every other
  failure clears them.

The planted bug `drop-refused-deferred-more` drops the refusal as the board did
before #265, so the declined page is never read again. `--bug-name
clear-rows-on-network-failure` plants a second one: the host clears the content
a lost connection must keep, and `offline-keeps-rows` fails because the model
recorded rows before the network-failed read.

## Server login cache

`spaces/irc/crates/core/examples/tear_server_login.rs` drives `ServerLogin`
through `ask_at`, the test-support seam added to `managed/login.rs` for the
account and clock a native client provides. Two accounts, an account switch
during a fetch, `forget` (through `forget_at`, the same seam on the model's
clock), `retry_now` and a clock the model moves across the renewal,
minimum-interval and backoff windows. The rules:

- a login is only ever offered to the account it was issued for, never after
  that account is superseded;
- `Error::DeviceRevoked` clears what was kept;
- a login is never offered past its expiry;
- requests keep the minimum interval and the failure backoff, and `asking`
  returns to `false` once a fetch settles.

The planted bug `return-superseded-login` keys the kept login by the server
alone, as the cache did before it was scoped to the account.

## Verification

Both models pass with `--fixed --seed 1 --runs 50 --max-steps 20`, fail with
exit code `1` under `--plant-bug`, and replay the shrunk failure identically
with `--replay <token> --twice`:

| Model | Shrunk failure | Replay token |
| --- | --- | --- |
| `tear_hub_listing` | `deferred-more-read` at step 1 (`ShowMoreDuringReload`), shrunk from 9 steps | `tpbt1_VFBCVAEBAxkeFdZKI4UBAAYOAAAAAIqIa7I` |
| `tear_hub_listing` with `--bug-name clear-rows-on-network-failure` | `offline-keeps-rows` at step 2 (`FailNext` network, `Reload`), shrunk from 9 steps | `tpbt1_VFBCVAEBAxkeFdZKI4UCAAwOAAAAAAAADAAAAAA_MvoV` |
| `tear_server_login` | `login-account` at step 3 (`Ask` Ada, `Switch` Bob, `Ask` Bob), shrunk from 4 steps | `tpbt1_VFBCVAEB1vbgYTnIFL8DAAQLAAAAAAADCwAAAAAABAsAAAAAw9EufQ` |

Replay for the first:

```sh
.local/tear-cli/bin/tear test --host .local/tear-models/tear_hub_listing \
  --test hub-listing --plant-bug --replay tpbt1_VFBCVAEBAxkeFdZKI4UBAAYOAAAAAIqIa7I --twice
```

`mise run check`, `mise run quality` (no new `rustqual . --findings` and no
baseline drop), `mise run audit` (no new ignores), `cargo shear` and
`cargo about` through `mise run licence-check` pass unchanged. The models are
`[[example]]` targets, so
`cargo tree --manifest-path Cargo.toml -p subspace --edges normal` names no
`tear-*` crate and no release archive or iOS core links Tear.
