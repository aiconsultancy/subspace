//! What the chat's approval card shows for one `session/request_permission`.
use super::Value;
use super::protocol::{permission_choice, permission_summary};
use crate::runtime::summary;

/// The longest request an approval card shows, in characters.
const CARD_LIMIT: usize = 16 * 1024;

/// The approval card's text for one `session/request_permission`: its
/// summary, then all of the request when the summary leaves some out.
pub(super) fn approval_card(agent: &str, params: &Value) -> String {
    let mut card = permission_summary(agent, params);
    let request = left_out(&card, &params["toolCall"]);
    let allow = permission_choice(&params["options"], true);
    if allow.is_some_and(|option| option["kind"] == "allow_always") {
        card.push_str(
            "\nThis agent offers no one-time approval. Allow also applies to later requests.",
        );
    }
    if request.is_empty() {
        return card;
    }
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

/// What `summary` leaves out of a tool call: every argument, described change
/// and location when one is missing, below the title when neither shows it.
fn left_out(summary: &str, call: &Value) -> String {
    let whole = |text: &str| summary::one_line(text, usize::MAX);
    let summary = whole(summary);
    let title = whole(call["title"].as_str().unwrap_or_default());
    let mut parts = [&call["rawInput"], &call["content"], &call["locations"]]
        .map(summary::argument_lines)
        .to_vec();
    parts.retain(|part| !part.is_empty());
    let title_shown = summary.contains(&title);
    // A shell call's title is often its command. Only a single argument equal
    // to it repeats it: `crate::repeats` also accepts a longer one, or another
    // letter case, and either would hide what the call does. The summary may
    // be cut, so it shows a part only when it holds the part from end to end.
    let shown = |part: &String| {
        let value = part.split_once('=').map(|(_, value)| value);
        let is_title = title_shown && value == Some(title.as_str());
        is_title || summary.contains(&whole(part))
    };
    if parts.iter().all(shown) {
        parts.clear();
    }
    if !title_shown && !whole(&parts.join("\n")).contains(&title) {
        parts.insert(0, title);
    }
    parts.join("\n")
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
        // With arguments too, both.
        let params = json!({"toolCall": {
            "title": "Edit",
            "rawInput": {"path": "notes/a.md"},
            "content": [{"type": "diff", "path": "notes/a.md", "oldText": "one", "newText": "two"}],
            "locations": [{"path": "notes/a.md", "line": 7}]
        }});
        let card = approval_card("OpenCode", &params);
        for part in ["path=notes/a.md\n", "\"newText\":\"two\"", "\"line\":7"] {
            assert!(card.contains(part), "{part}: {card}");
        }
        // Lines the summary cuts off, though each repeats one it shows.
        let tidy = format!("rm -rf build/tmp\necho {}\nrm -rf build", "x".repeat(85));
        let restart = ["make restart\nsleep 30"; 12].join("\n");
        for command in [tidy, restart] {
            let params =
                json!({"toolCall": {"title": "Clean up", "rawInput": {"command": command}}});
            let card = approval_card("OpenCode", &params);
            assert!(card.ends_with(&format!("\n\ncommand={command}")), "{card}");
        }
        for arguments in [
            json!({"command": "make test"}),
            json!({"path": "notes/a.md", "limit": 20}),
        ] {
            let short = json!({"toolCall": {"title": "Check it", "rawInput": arguments}});
            assert_eq!(
                approval_card("OpenCode", &short),
                permission_summary("OpenCode", &short)
            );
        }
    }

    #[test]
    fn an_approval_card_does_not_repeat_the_title() {
        let run = |title: &str, command: &str| {
            let call = json!({"title": title, "rawInput": {"command": command}});
            approval_card("OpenCode", &json!({"toolCall": call}))
        };
        assert_eq!(run("make test", "make test"), "OpenCode asks to make test");
        // A command too long for the summary is shown whole, once.
        let long = format!("{}&& echo last", "true && ".repeat(30));
        assert_eq!(run(&long, &long).matches("echo last").count(), 1);
        // A command that differs only in case, or runs a word of the title
        // again, is another command.
        assert!(run("git branch -d old", "git branch -D old").contains("-D old"));
        assert!(run("make test", "make test\nmake").ends_with("\nmake"));
        // Without a title, no empty line stands in for it.
        let untitled = json!({"toolCall": {"rawInput": {"files": ["notes/a.md"]}}});
        assert_eq!(
            approval_card("OpenCode", &untitled),
            "OpenCode asks to use a tool\n\nfiles=[\"notes/a.md\"]"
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
        // Allow cannot send an option without an id, so the lasting one it is.
        let nameless = json!({"kind": "allow_once"});
        assert!(ask(json!([nameless, lasting])).contains("no one-time approval"));
    }
}
