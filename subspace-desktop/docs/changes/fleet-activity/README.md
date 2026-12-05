# Shared fleets and fleet activity

## Intent

Let several fleets work on an initiative and let an initiative list its GitHub
repositories once. Give operators one place to investigate checkout results.

## Specification

Subspace Web administrators select fleets and GitHub repositories in
**Initiatives and access**. The first fleet is primary for work that needs one
recipient. When no fleet is selected, the initiative inherits the nearest
ancestor's assignments. Projects can select repositories from that catalogue
and keep their own pull request links.

The fleet maintenance timer reads the enabled repositories for its initiatives,
adds missing checkouts, and reports ready, waiting and failed outcomes to
**Fleet activity**. The log supports fleet, event, outcome and repository filters.

## Delivery

New databases use one schema baseline. Existing databases apply any outstanding
legacy migrations, retain their migration history and record the baseline once.
The upgrade backfills initiative repositories from existing project links.

## Verification

- Exercise signed fleet checkout and reports on PostgreSQL and SQLite.
- Check the one-migration clean install and the in-place upgrade on both backends.
- Check the web route, keyboard-accessible filters and activity rendering.

[Web evidence](../../../../subspace-web/docs/changes/fleet-activity/README.md)
