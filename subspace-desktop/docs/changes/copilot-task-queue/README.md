# Copilot Agents Queue

The [queue change record](../../../../subspace-framework/docs/changes/copilot-task-queue/README.md)
describes storage and settlement. In the existing Copilot Agents Space, the
navigator opens the Queue and the inspector shows the selected prompts and
combined length. Sending opens a dismissible confirmation for the exact
prompt. The read-only `queue` action is documented in the Space's help.

The following fixture uses two fictional prompts for the same repository.
It stops at confirmation, before dispatching a task.

![Before: the Copilot Agents navigator has no Queue view.](evidence/before-tasks.png)

![Queue with two prompts and no selection.](evidence/queue.png)

![Both prompts selected, with the combined length in the inspector.](evidence/selected.png)

![Confirmation showing the destination, literal combined prompt and Start action.](evidence/confirmation.png)

![The Queue opened from the toolbar while the navigator was hidden.](evidence/navigator-hidden.png)
