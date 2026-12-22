# Issue assignee and owner filters

Open **Filters** on the issue list or board. Tick any number of entries
in **Assignee** or **Owner**. Each filter matches any of its ticked
entries. With both filters set, an issue must match an assignee and an
owner. Use **Clear selection** in a menu to clear that filter.

Assignee offers people and agents. Owner offers people because the API
requires a human owner. Each menu also offers the signed-in person and
issues where that role is empty. The filters keep selections across
project changes. The address holds the selected IDs and accepts the
earlier single-value form. It stores each selection set in a fixed order,
so selecting the same people produces the same link. Sub-issues show
their parent context while other sub-issues follow the same filters.

In **My issues**, the **Owner** filter supports multiple selections on
**Assigned to me** and **Following**. The **I own** tab uses the
signed-in owner and keeps the selections ready for the other two tabs.

## Mock captures

| View                            | Before                              | After                             | Review                                   |
| ------------------------------- | ----------------------------------- | --------------------------------- | ---------------------------------------- |
| List in Twilight Two            | [Before](evidence/dark-before.png)  | [After](evidence/dark-after.png)  | [Review card](evidence/dark-review.png)  |
| Board in Subspace Channel Light | [Before](evidence/light-before.png) | [After](evidence/light-after.png) | [Review card](evidence/light-review.png) |
