# Collaborating on project decisions

Open a decision by its reference, such as `D-00042-ACME`. Use its comments to
discuss the proposal or the current answer. Comments and replies can link to
members with the same mention syntax as issue comments. Mentioned members
receive an inbox notification. A deleted comment remains in its thread so
readers can still follow the replies.

A project lead, organisation administrator or assignee with write access can
change an accepted or rejected answer. The decision records the reason for
the change and keeps the previous answer in its history. Reopening clears the
current answer and makes the decision a proposal again. If an approval is
revoked, dependent work sees that immediately.

The inbox links notices to the decision or comment and includes a linked issue
when available. Live clients can refresh from `decisionChanged` on the
existing project update stream. Agents can read the answer history and post
comments through the tracker MCP tools. See the [API guide](../subspace-api/docs/decision-collaboration.md)
for routes, version checks, visibility and tool inputs.
