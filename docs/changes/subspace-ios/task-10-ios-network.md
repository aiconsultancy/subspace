---
from: delivery.md
status: draft
created: "2026-12-08"
approval:
  by: null
  date: null
depends-on:
  - task-08-client-proxies.md
  - task-09-ios-pairing.md
work-items: []
---

# Task 10: Network modes, TailscaleKit and embedded pairing

## Objective and coverage

Network modes, TailscaleKit and embedded pairing. Covers REQ-04 step 1, REQ-05 and leaving the tailnet on revocation (REQ-09). Starts once specification question 7 is answered.

## Scope and prerequisites

`subspace-ios/Subspace/Network`, a pinned libtailscale build.

## Work

- [ ] Automatic, Existing network and Embedded modes as REQ-05 describes, with TailscaleKit built from a pinned commit and its privacy manifest audited. Join Headscale with the link's key before redemption, and leave the tailnet on revocation.

## Acceptance and verification

- [ ] A-01, A-02 and A-05 on a device.

## Evidence

None yet.
