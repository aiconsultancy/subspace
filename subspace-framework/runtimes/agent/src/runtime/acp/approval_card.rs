//! What the chat's approval card shows for one `session/request_permission`.
use super::Value;
use super::protocol::permission_summary;
use crate::runtime::summary;

/// The longest request an approval card shows, in characters.
const CARD_LIMIT: usize = 16 * 1024;

/// Whether a yes can only be the lasting choice.
fn only_lasting_approval(options: &Value) -> bool {
    let offers = |kind: &str| {
        options.as_array().is_some_and(|options| {
            options
                .iter()
                .any(|option| option["kind"].as_str() == Some(kind))
        })
    };
    offers("allow_always") && !offers("allow_once")
}

/// The approval card's text for one `session/request_permission`: its
/// summary, then all of the request when the summary leaves some out.
pub(super) fn approval_card(agent: &str, params: &Value) -> String {
    let call = &params["toolCall"];
    let summary = permission_summary(agent, params);
    let title = summary::one_line(call["title"].as_str().unwrap_or_default(), usize::MAX);
    let details = [&call["rawInput"], &call["content"], &call["locations"]]
        .into_iter()
        .map(summary::argument_lines)
        .find(|details| !details.is_empty())
        .unwrap_or_default();
    let mut card = summary.clone();
    if only_lasting_approval(&params["options"]) {
        card.push_str(
            "\nThis agent offers no one-time approval. Allow also applies to later requests.",
        );
    }
    if summary.contains(&title) && details.lines().all(|line| summary.contains(line)) {
        return card;
    }
    let request = format!("{title}\n{details}");
    let length = request.chars().count();
    if length > CARD_LIMIT {
        let missing = length - CARD_LIMIT;
        card.push_str(&format!(
            "\nThe request is too long to show. {missing} characters are missing at its end."
        ));
    }
    card.push_str("\n\n");
    card.extend(request.chars().take(CARD_LIMIT));
    card
}

#[cfg(test)]
mod tests {
    use super::{approval_card, permission_summary};
    use serde_json::{Value, json};

    #[test]
    fn an_approval_card_shows_all_that_its_summary_leaves_out() {
        let title = format!("Run {}, then the last step", "a long step ".repeat(20));
        let params = json!({"toolCall": {"title": title, "rawInput": {
            "command": format!("{} && echo last", "true ".repeat(60)),
            "files": ["notes/a.md", "notes/b.md"],
            "options": {"recursive": true}
        }}});
        let card = approval_card("OpenCode", &params);
        for part in ["then the last step", "echo last", "notes/b.md", "recursive"] {
            assert!(card.contains(part), "{part}: {card}");
        }
        // An argument that repeats the title still shows the rest of itself.
        let params =
            json!({"toolCall": {"title": "echo", "rawInput": {"command": "echo and more"}}});
        assert!(approval_card("OpenCode", &params).ends_with("command=echo and more"));
        // Without arguments, the change the agent describes.
        let params = json!({"toolCall": {"title": "Edit", "rawInput": {}, "content": [
            {"type": "diff", "path": "notes/a.md", "oldText": "one", "newText": "two"}
        ]}});
        assert!(approval_card("OpenCode", &params).contains("\"newText\":\"two\""));
        let short =
            json!({"toolCall": {"title": "Run tests", "rawInput": {"command": "make test"}}});
        assert_eq!(
            approval_card("OpenCode", &short),
            permission_summary("OpenCode", &short)
        );
    }

    #[test]
    fn an_approval_card_says_what_it_cannot_show() {
        let params =
            json!({"toolCall": {"title": "Write", "rawInput": {"text": "x".repeat(20_000)}}});
        let card = approval_card("OpenCode", &params);
        assert!(card.contains("characters are missing at its end"), "{card}");
        assert!(card.chars().count() < 17_000);
    }

    #[test]
    fn an_approval_card_says_when_allow_is_lasting() {
        let ask = |options: Value| {
            approval_card(
                "OpenCode",
                &json!({"toolCall": {"title": "Run tests"}, "options": options}),
            )
        };
        let lasting = json!({"optionId": "always", "kind": "allow_always"});
        let once = json!({"optionId": "once", "kind": "allow_once"});
        assert!(ask(json!([lasting])).contains("no one-time approval"));
        assert_eq!(ask(json!([lasting, once])), "OpenCode asks to Run tests");
    }
}
