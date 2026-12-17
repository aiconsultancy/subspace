//! JSON wire fixtures for live Stargate Session Flow tests.

pub(super) const LIVE_FLOW_JSON: &str = r##"{
  "apiVersion": 1,
  "generatedAt": 1750000000000,
  "fleetName": "Aurora Live",
  "age": "24h",
  "sessions": [
    {
      "id": "admiral-vega",
      "sessionId": "ses_admiral",
      "agentId": "admiral",
      "name": "Rear Admiral Vega",
      "shipName": "Aurora",
      "role": "rear_admiral",
      "depth": 0,
      "backend": "opencode",
      "model": "claude-opus-4",
      "status": "active",
      "summary": "Coordinating fleet release",
      "updatedAt": 1749999940000,
      "diffsSupported": true,
      "streamSupported": true,
      "children": []
    },
    {
      "id": "captain-lark",
      "sessionId": "ses_captain",
      "agentId": "lark",
      "name": "Captain Lark",
      "shipName": "Desktop",
      "role": "captain",
      "parentId": "admiral-vega",
      "depth": 0,
      "backend": "opencode",
      "model": "claude-sonnet-4",
      "status": "streaming",
      "summary": "Implementing Session Flow",
      "updatedAt": 1749999940000,
      "diffsSupported": true,
      "streamSupported": true,
      "children": []
    },
    {
      "id": "crew-nova",
      "sessionId": "ses_crew_1",
      "agentId": "lark",
      "member": "nova",
      "name": "Nova",
      "shipName": "Desktop",
      "role": "crew",
      "parentId": "captain-lark",
      "depth": 0,
      "backend": "opencode",
      "model": "claude-sonnet-4",
      "status": "streaming",
      "summary": "Wiring live endpoints",
      "updatedAt": 1749999940000,
      "diffsSupported": true,
      "streamSupported": true,
      "children": [
        {
          "id": "sub-nova-audit",
          "sessionId": "ses_sub_1",
          "agentId": "lark",
          "name": "Audit helper",
          "role": "subagent",
          "parentId": "crew-nova",
          "parentSessionId": "ses_crew_1",
          "depth": 1,
          "backend": "opencode",
          "status": "active",
          "summary": "Auditing headers",
          "updatedAt": 1749999940000,
          "diffsSupported": true,
          "streamSupported": true,
          "children": [
            {
              "id": "sub-nova-nested",
              "sessionId": "ses_sub_2",
              "agentId": "lark",
              "name": "Nested verifier",
              "role": "subsession",
              "parentId": "sub-nova-audit",
              "parentSessionId": "ses_sub_1",
              "depth": 2,
              "backend": "opencode",
              "status": "streaming",
              "summary": "Checking 404 isolation",
              "updatedAt": 1749999940000,
              "diffsSupported": true,
              "streamSupported": true,
              "children": []
            }
          ]
        }
      ]
    }
  ],
  "threads": [
    {
      "id": "irc:#bridge:msg_root_99",
      "transport": "irc",
      "channel": "#bridge",
      "rootId": "msg_root_99",
      "title": "Live Session Flow rollout",
      "status": "streaming",
      "summary": "IRC thread routed across Admiral, Lark, and Nova",
      "updatedAt": 1749999940000,
      "participantIds": [
        "admiral-vega",
        "captain-lark",
        "crew-nova",
        "sub-nova-audit",
        "sub-nova-nested"
      ],
      "edges": [
        {
          "id": "e1",
          "source": "admiral-vega",
          "target": "captain-lark",
          "label": "dispatch",
          "active": true,
          "threadId": "irc:#bridge:msg_root_99",
          "kind": "dispatch"
        },
        {
          "id": "e2",
          "source": "captain-lark",
          "target": "crew-nova",
          "label": "task",
          "active": true,
          "threadId": "irc:#bridge:msg_root_99",
          "kind": "task"
        },
        {
          "id": "e3",
          "source": "crew-nova",
          "target": "sub-nova-audit",
          "label": "sub-agent",
          "active": true,
          "threadId": "irc:#bridge:msg_root_99",
          "kind": "subagent"
        },
        {
          "id": "e4",
          "source": "sub-nova-audit",
          "target": "sub-nova-nested",
          "label": "sub-session",
          "active": true,
          "threadId": "irc:#bridge:msg_root_99",
          "kind": "subsession"
        }
      ]
    }
  ]
}"##;

pub(super) const LIVE_TRANSCRIPT_JSON: &str = r##"{
  "apiVersion": 1,
  "sessionId": "ses_crew_1",
  "agentId": "lark",
  "member": "nova",
  "backend": "opencode",
  "detail": "full",
  "diffsSupported": true,
  "turns": [
    {
      "id": "turn-1",
      "createdAt": 1749999940000,
      "status": "completed",
      "threadId": "irc:#bridge:msg_root_99",
      "items": [
        {"kind": "prompt", "author": "lark", "text": "s=irc;c=%23bridge;t=msg_root_99;m=msg_root_99;u=lark\n\nWire live transcripts."},
        {"kind": "reasoning", "text": "Checking diff bounds before rendering."},
        {"kind": "tool", "name": "cargo_test", "summary": "Ran tests", "status": "completed", "input": "cargo test", "output": "ok"},
        {"kind": "reply", "text": "Wired live transcript and diff projection."}
      ]
    }
  ]
}"##;

pub(super) const LIVE_DIFF_JSON: &str = r##"{
  "apiVersion": 1,
  "sessionId": "ses_crew_1",
  "agentId": "lark",
  "supported": true,
  "totalFiles": 1,
  "additions": 3,
  "deletions": 1,
  "truncated": false,
  "files": [
    {
      "path": "spaces/session-flow/src/live.rs",
      "status": "modified",
      "summary": "Project SessionFlowGraph",
      "additions": 3,
      "deletions": 1,
      "patch": "@@ -1,2 +1,4 @@\n-old\n+new\n+more\n+lines"
    }
  ]
}"##;

pub(super) const LIVE_ACTIVITY_JSON: &str = r#"{
  "agent": {"id": "lark", "role": "captain", "backend": "opencode", "collected": true},
  "cursor": {"generation": "g1", "seq": 5},
  "turns": [
    {
      "id": "live-cap",
      "seq": 2,
      "status": "running",
      "startedAt": 1749999990000,
      "updatedAt": 1749999995000,
      "usage": {"steps": 1, "tokens": {"input": 120, "output": 45}, "cost": 0.01},
      "session": {"id": "ses_captain"},
      "items": [
        {"kind": "text", "id": "i1", "seq": 2, "startedAt": 1749999990000, "updatedAt": 1749999995000, "status": "streaming", "text": "Captain live reply"}
      ]
    }
  ]
}"#;

pub(super) const LIVE_CREW_ACTIVITY_JSON: &str = r#"{
  "agent": {"id": "lark", "member": "nova", "role": "captain", "backend": "opencode", "collected": true},
  "cursor": {"generation": "g1", "seq": 6},
  "turns": [
    {
      "id": "live-sub1",
      "seq": 3,
      "status": "running",
      "startedAt": 1749999991000,
      "updatedAt": 1749999996000,
      "session": {"id": "ses_sub_1", "parent": {"turnId": "live-crew"}},
      "items": [
        {"kind": "reasoning", "id": "i2", "seq": 3, "startedAt": 1749999991000, "updatedAt": 1749999996000, "status": "completed", "text": "Depth-1 sub-agent reasoning"}
      ]
    },
    {
      "id": "live-sub2",
      "seq": 4,
      "status": "running",
      "startedAt": 1749999992000,
      "updatedAt": 1749999997000,
      "session": {"id": "ses_sub_2", "parent": {"turnId": "live-sub1"}},
      "items": [
        {"kind": "tool", "id": "i3", "seq": 4, "startedAt": 1749999992000, "updatedAt": 1749999997000, "callId": "c1", "name": "grep", "status": "completed", "rawInput": "404", "content": [{"type": "text", "text": "matched"}]}
      ]
    }
  ]
}"#;

pub(super) const FLEET_OVERVIEW_WITHOUT_FLOW: &str = r#"{
  "id": "aurora",
  "name": "Aurora Legacy",
  "gateway": {"features": []},
  "admiral": {
    "id": "admiral",
    "name": "Admiral Vega",
    "backend": "opencode",
    "transport": "irc",
    "activity": "idle"
  },
  "ships": []
}"#;

pub(super) const FLEET_OVERVIEW_WITH_FLOW: &str = r#"{
  "id": "aurora",
  "name": "Aurora Live",
  "gateway": {"features": [{"key": "api.sessionFlow", "enabled": true}]},
  "admiral": {
    "id": "admiral",
    "name": "Admiral Vega",
    "backend": "opencode",
    "transport": "irc",
    "activity": "running"
  },
  "ships": []
}"#;
