# Faster test fixtures

## Intent

Reduce repeated work in Framework tests without removing behaviour checks.

## Spec

Keep theme validation, image size limits, shell interactions, layout cases and
report form checks. Keep mutable test state separate between fixtures.

## Delivery

Cache parsed theme documents and a large encoded image in test processes. Use
the themes selected by shell fixtures; catalogue tests load every theme. Reuse
windows within independent layout cases and avoid external credential processes
in the offline repository fixture. Set long form inputs through their state;
short inputs still use simulated typing.

The earlier warm measurement on the source checkout reported median elapsed
time of 125.668 s before and 92.711 s after, and CPU time of 708 s before and
362 s after. These measurements precede restoration of the full bundled-theme
validation test and do not establish the final branch's performance.

## Tasks

- [x] Share immutable test inputs and reduce repeated fixture setup.
- [x] Retain rejection through `validate_custom_theme` for every bundled name.
- [ ] Complete independent review of the final diff before merge.
