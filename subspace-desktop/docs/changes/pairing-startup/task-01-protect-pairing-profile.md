---
from: delivery.md
status: ready
created: "2026-12-07"
depends-on: []
work-items: []
---

# Protect the pairing profile

Cover REQ-01 and the product parts of REQ-02 through REQ-05. Use the
existing startup validation and identity namespace. Check the actual files
after successful, rejected and cancelled setup, including corrupt identity,
malformed settings and a missing invite. Add regression tests for the
pending identity and profile conflict before considering the path safe.
