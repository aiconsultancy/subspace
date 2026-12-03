# Initiative fleet checkout

## Intent

Let an organisation administrator provision linked project repositories to the
fleet already assigned to the initiative.

## Specification

Projects settings shows a Fleet checkout section for administrators when the
Subspace API advertises support. Each linked repository has an Enable fleet
checkout switch. Save applies the selected switches together with the version
shown by the API. Earlier servers keep the existing Projects settings.

The fleet reads enabled repositories across its assigned initiatives,
including inherited assignments. Its installer keeps the explicit default
and only adds checkouts. Turning off a switch leaves provisioned checkouts in
place for the operator to retire.

## Delivery and verification

The API persists the per-link setting and authorises fleet reads using the
registered rear admiral. The installer uses a maintenance timer to provision
checkouts from that feed. The settings editor uses the shared toggle, feedback
and action controls. No board, new component or additional connection is needed.

The [native fixture capture](evidence/fleet-checkout.png) shows an
administrator's repository switches before enabling a checkout.

## Tasks

- Validate administrator writes, signed fleet reads and version conflicts against PostgreSQL.
- Validate the installer's explicit default, additive checkouts and scheduling.
- Capture and verify the Projects settings controls with the isolated fixture.
