# Fleet Console Engineer status

## Intent

Show what the Chief Engineer knows about a fleet in Fleet Console, read-only,
from fixtures until the gateway publishes it (SUB-175, SUB-DOC-11 §5 and §7
item 5).

## Specification

Fleet Console reads the optional `engineer` field of `V1Fleet`, on
`GET /api/v1/fleet` and the `fleet` event, as the version 1 document that
`subspace-installer/lib/engineer_status_publish.py` builds.

| On the wire | The fleet inspector shows |
| --- | --- |
| Field omitted (no Engineer provider, or an older gateway) | No Engineer section and no error |
| `null` (supported, no snapshot) | "Engineer status unavailable" |
| `{"version": 1, "error": "snapshot-invalid"}`, another version, or not an object | "Engineer status could not be read" |
| A version 1 document | Health, active, next and last work, a defer or maintenance-window pause, pending decision identifiers, the rollout's state, wave, role and targets, and each component's running and proposed revision with its drift |

- The field is checked on its own: no value of it makes an otherwise valid
  fleet invalid.
- Health reads **Healthy** only for `state: "ok"` with `ok: true`. `ok: false`
  is **Failing** even with no failing checks named; a stale result reads
  **Not checked recently**; anything else reads **Unknown**.
- A field out of its shape shows as unknown and is never filled in: no wave
  details, targets or revisions are inferred from what is missing.
- The section is the same in Space, Movies and Business. It has no buttons
  or links and asks the gateway for nothing.

## Delivery

- `src/engineer.js` reads the field and builds the section; `src/inspector.js`
  adds it to the fleet panel and `src/universe.js` orders it after System.
- `test/engineer-fixtures.js` holds a fictional fixture per wire form and state:
  absent, unavailable, invalid, unsupported version, healthy, failing with no
  labels, stale, null health, canary running, halted canary with fleet B
  untouched, deferred with a pending decision, and malformed fields.
- `test/engineer.test.js` checks the fleet contract, the reading of each wire
  form and the rendered section for each fixture.

The Rust fleet client (`clients/fleet`) has no `engineer` field, so native
readers of the fleet document drop it. Fleet Console reads the Fleet API with
its own `fetch`, so this does not affect it.

The fictional Fleet API (`scripts/fleet_api_test_server.py --engineer`) serves
the same states for app captures: `omitted` (the default, so the fleet keeps
its old shape), `healthy`, `canary`, `halted` (the aurora fleet failed, fleet-b
still pending) and `deferred` (an operator's defer and the fictional decision
D-00042-FIX). Each state is the same document every run. `capture.sh` passes
`CAPTURE_FLEET_ENGINEER` to it and refuses an unknown state or one without
`CAPTURE_FLEET_API=1`.

## Evidence

The section was rendered from the fixtures with the Space's stylesheet in a
static page and captured with Playwright at 400 px wide, dark scheme, for
review.

App captures run on macOS with the desktop toolchain: Fleet Console is a web
Space, and Linux builds show no web Spaces. Each uses Twilight Two, the
fictional Fleet API and a 1440 × 900 window, as
[Isolated desktop capture](../../capture.md) shows under the Fleet Console
Engineer section: first the base branch with no Engineer option
(`dist/capture/engineer-base/fleet-console.png`), then the branch one state at
a time (`dist/capture/engineer-<state>/fleet-console.png`). Each shows the
aurora fleet's tier with the inspector's Engineer section after System, or no
section for the base and `omitted`. If the section is cut off, capture every
image again at one taller size, as the guide says.

The review cards then come from Capn, run from the repository root, with a
spec per card beside the captures in `evidence/`:

| Card | Panels | Shows |
| --- | --- | --- |
| `engineer-gateway.png` | `base` (before), `healthy` (after) | The base shows no section; a gateway with the field shows a verified healthy fleet. `omitted` on the branch should match the base |
| `engineer-canary.png` | `canary` | The running canary: applying, proposed revision, fleet-b pending, health unknown |
| `engineer-halted.png` | `halted` | The halted canary: failing health, the health failure, drift, fleet-b untouched |
| `engineer-deferred.png` | `deferred` | The operator's defer and the pending decision, with no control |

```sh
uv run tools/capn/capn.py subspace-desktop/docs/changes/fleet-console-engineer/evidence/engineer-gateway.json \
  subspace-desktop/docs/changes/fleet-console-engineer/evidence/engineer-gateway.png
```

## Tasks

- [x] Read the optional field without affecting the fleet contract.
- [x] Fleet inspector section for every wire form, in every universe.
- [x] Fixture matrix and tests.
- [x] Fictional Fleet API states and capture option.
- [ ] App captures and Capn review cards on a capture runner.
