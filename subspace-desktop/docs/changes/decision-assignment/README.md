# Decision assignment and comments

The Decisions Space shows the person assigned to respond to a proposed decision. Authorised people can change the assignment, make the proposal open to eligible people or withdraw it with a reason. The response dialog accepts a comment on either outcome and keeps required option notes and document revision notes.

The change uses the existing workspace layout, inspector, dialog, palette and account-bound API client. The Decisions tests cover navigator counts, status and versioned writes. The API tests cover assignment, response permissions, migration and withdrawal.

The screenshots use fictional accounts in the Twilight Two theme. The first is from `main` before the change, at `b6da29981907460a5be6e365175f69cc380ff026`. The remaining images use the `answer-notes` fixture.

- [Decision before assignment support](evidence/before.png)
- [Decision assignment and actions](evidence/assignment.png)
- [Optional comment when confirming a choice](evidence/answer-comment.png)
- [Optional comment when rejecting a decision](evidence/reject-comment.png)

## NETT connections

The NETT connector enables ordinary decision actions when the selected organisation advertises `decisionLifecycle`. It reads the decision's permissions and eligible people from the current organisation. Assignment, withdrawal and responses use the existing versioned NETT decision route. The connector displays the NETT rejection reason as the response comment and retains the facts from each historical snapshot.

The client tests cover the versioned payloads, response fields and fallback on an older NETT server. The NETT API capability and live compatibility checks govern rollout.
