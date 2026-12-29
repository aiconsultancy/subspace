# Other answer

When none of the proposed choices fits, select **Other answer…** on an open choice decision and enter an alternative. The alternative is the answer. Desktop uses the text field for the answer. The API also accepts a separate optional note. Existing approval and rejection actions stay available.

Apply the PostgreSQL or SQLite migrations before deploying the API, then update Desktop. Existing answers have no custom text. The API checks the decision version and caller, rejects mixed choices and protects private answers in history. Document and design approvals keep their existing controls.

## Fixture checks

Use the Decisions answer-notes scenario. Compare the original [actions](evidence/before.png) with the [new actions](evidence/choice.png), then open the [dialogue](evidence/dialog.png). Check blank input and the 2,000-character limit. Verify the selected answer in the decision and its history after a change.

![Choice actions](evidence/compare.png)
![Writing an alternative](evidence/answer.png)
