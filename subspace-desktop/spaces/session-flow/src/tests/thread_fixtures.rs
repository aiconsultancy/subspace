//! JSON fixtures for multi-thread attribution and live-merge regression tests.

pub(super) const TWO_THREAD_FLOW_JSON: &str = r##"{
  "apiVersion": 1,
  "generatedAt": 1750000000000,
  "fleetName": "Aurora Live",
  "age": "24h",
  "sessions": [
    {
      "id": "captain-lark",
      "sessionId": "ses_lark",
      "agentId": "lark",
      "name": "Captain Lark",
      "shipName": "Desktop",
      "role": "captain",
      "depth": 0,
      "backend": "opencode",
      "model": "claude-sonnet-4",
      "status": "streaming",
      "summary": "Shared captain",
      "updatedAt": 1749999940000,
      "diffsSupported": true,
      "streamSupported": true,
      "children": []
    }
  ],
  "threads": [
    {
      "id": "thread-a",
      "transport": "irc",
      "channel": "#bridge",
      "rootId": "msg_a",
      "title": "Thread A",
      "status": "active",
      "summary": "First thread",
      "updatedAt": 1749999940000,
      "participantIds": ["captain-lark"],
      "edges": []
    },
    {
      "id": "thread-b",
      "transport": "irc",
      "channel": "#bridge",
      "rootId": "msg_b",
      "title": "Thread B",
      "status": "active",
      "summary": "Second thread",
      "updatedAt": 1749999950000,
      "participantIds": ["captain-lark"],
      "edges": []
    }
  ]
}"##;

pub(super) const TWO_THREAD_TRANSCRIPT_JSON: &str = r##"{
  "apiVersion": 1,
  "sessionId": "ses_lark",
  "agentId": "lark",
  "backend": "opencode",
  "detail": "full",
  "diffsSupported": true,
  "turns": [
    {
      "id": "turn-a",
      "createdAt": 1749999900000,
      "status": "completed",
      "threadId": "thread-a",
      "items": [{"kind": "prompt", "author": "operator", "text": "Inspect thread A"}]
    },
    {
      "id": "turn-unscoped",
      "createdAt": 1749999930000,
      "status": "completed",
      "items": [{"kind": "reply", "text": "Unattributed maintenance check"}]
    }
  ]
}"##;

pub(super) const TWO_THREAD_ACTIVITY_JSON: &str = r#"{
  "agent": {"id": "lark", "role": "captain", "backend": "opencode", "collected": true},
  "cursor": {"generation": "g1", "seq": 9},
  "turns": [
    {
      "id": "turn-a",
      "seq": 8,
      "status": "running",
      "startedAt": 1749999900000,
      "updatedAt": 1749999990000,
      "session": {"id": "ses_lark"},
      "items": [
        {"kind": "text", "id": "i1", "seq": 8, "startedAt": 1749999900000, "updatedAt": 1749999990000, "status": "streaming", "text": "Updated verified reply"}
      ]
    },
    {
      "id": "turn-live",
      "seq": 9,
      "status": "running",
      "startedAt": 1749999995000,
      "updatedAt": 1749999999000,
      "session": {"id": "ses_lark"},
      "items": [
        {"kind": "text", "id": "i2", "seq": 9, "startedAt": 1749999995000, "updatedAt": 1749999999000, "status": "streaming", "text": "Fresh unattributed live stream"}
      ]
    }
  ]
}"#;
