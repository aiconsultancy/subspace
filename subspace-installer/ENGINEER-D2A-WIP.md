# D2a checkpoint — remove before delivery

No implementation started. This branch is paused pending the D1 fixes;
recheck the scan, retry, and outbox contracts after updating the stack.

- Use a separate Engineer worker process and lock. The D1 check lock should
  cover only admission/rescanning, never the model process. Keep a durable
  running receipt so conflicting repairs can coordinate without blocking
  the health loop; do not hold local repairs behind a queued model job.
- Deduplicate automatic jobs per fault episode and future operator jobs per
  request ID. Commit admission before launch. Re-scan before launch and after
  completion. After interruption, observe actual state and never replay the
  old turn. An ambiguous run or a run that may have invoked tools is held,
  not retried as a safe provider failure.
- The installed OpenCode CLI supports `run --format json --file` and
  `session export`. Use a private config, HOME and database, and a trusted
  instruction separate from the diagnostic attachment. Accept a verified
  terminal event and matching session/model from export; do not retain raw
  transcripts or trust a model success claim over the post-run check.
- D2b supplies the provider template and systemd `proxy-key` credential.
  Pass the key only to the inference child's environment. Missing access
  records model unavailability and leaves D1 working. Apply the 8-step,
  5-minute process-group limit and 5/15/60-minute retry ladder, then hold.
- Remaining: implementation, installer module copy, stub-runner tests and
  the pre-PR hook loop. Keep this branch local.
