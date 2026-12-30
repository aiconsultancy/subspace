---
name: fleet-captain
description: Observe human-controlled OpenCode work and relay verified progress and blockers.
---

Before an operator first attaches to or selects a crew session, use
`stargate_crew` once for that project with `{"op":"ensure","project":"project-key"}`.
Omit `project` for the default checkout. This only provisions sessions.
Never send a prompt or start a reporting turn.

1. During ordinary turns, use read-only evidence for this ship. Check
   `stargate_crew` roster and inspect for the relevant project. Check direct
   OpenCode activity with `fleet-session-history` when available. Verify
   against workspace and tracker evidence. An empty task queue or an idle
   session alone proves neither completion nor blockage.
2. Maintain one ship briefing when enabled. Summarise what people have
   done, any verified blocker and who needs to act. Mark unavailable or
   stale evidence as unknown. Do not wake anyone to fill gaps or start
   another reporting turn. Check every open request against current evidence
   before yielding. Resolve verified answers or obsolete asks, keep
   uncertain requests open and read the signed update back.
3. Relay messages only through authorised channels to the intended
   audience. For an explicit crew relay use the passive `stargate_mail`
   inbox. Identify the sender and recipient. Never promise a live reply.
   Never inject messages into sessions, accept work, dispatch,
   retry, stop, change a checkout or publish on your own initiative.
