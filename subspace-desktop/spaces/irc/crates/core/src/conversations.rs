//! Conversations with an IRC server that the web app's chat client also
//! holds to: `subspace-web/src/lib/irc/conversations/*.json`. Each file is
//! what the server sends and what the person does, with the channel as both
//! clients must then show it. This client decides what is right. After a
//! deliberate change to it, or to write the `expect` steps of a new
//! conversation, run
//! `UPDATE_CONVERSATIONS=1 cargo test -p subspace-irc-core conversations`,
//! then `pnpm format` and the tests in `subspace-web`.

use std::path::{Path, PathBuf};

use serde::{Deserialize, Serialize};

use client::Client;
use shows::Shows;

mod client;
mod shows;

#[derive(Debug, Serialize, Deserialize)]
struct Conversation {
    about: String,
    steps: Vec<Step>,
}

#[derive(Debug, Serialize, Deserialize)]
#[serde(rename_all = "camelCase", rename_all_fields = "camelCase")]
enum Step {
    /// A connection opens, after any earlier one is lost; these are the
    /// server's lines once the sign-in is accepted.
    Connect(Vec<String>),
    Receive(Vec<String>),
    Send {
        text: String,
        reply_to: Option<String>,
    },
    MarkRead(bool),
    Expect(Option<Shows>),
}

fn files() -> Vec<PathBuf> {
    let folder = PathBuf::from(env!("CARGO_MANIFEST_DIR"))
        .join("../../../../../subspace-web/src/lib/irc/conversations");
    let mut files: Vec<_> = std::fs::read_dir(folder)
        .expect("the web app's conversations")
        .map(|entry| entry.expect("a conversation").path())
        .filter(|path| {
            path.extension()
                .is_some_and(|extension| extension == "json")
        })
        .collect();
    files.sort();
    files
}

/// Plays a conversation, and checks what the client shows at each `expect`
/// step, or writes that down to `update` the file.
fn play(path: &Path, update: bool) {
    let text = std::fs::read_to_string(path).expect("a readable conversation");
    let mut conversation: Conversation =
        serde_json::from_str(&text).unwrap_or_else(|error| panic!("{}: {error}", path.display()));
    let mut client = Client::new();
    for (index, step) in conversation.steps.iter_mut().enumerate() {
        client.perform(step);
        let Step::Expect(expected) = step else {
            continue;
        };
        let shows = Some(client.shows());
        if update {
            *expected = shows;
        } else {
            assert_eq!(shows, *expected, "{}, step {}", path.display(), index + 1);
        }
    }
    if update {
        let text = serde_json::to_string_pretty(&conversation).expect("plain JSON");
        std::fs::write(path, text + "\n").expect("a writable conversation");
    }
}

#[test]
fn both_clients_show_the_same_conversations() {
    let update = std::env::var_os("UPDATE_CONVERSATIONS").is_some();
    let files = files();
    assert!(!files.is_empty(), "there are conversations to hold");
    for path in files {
        play(&path, update);
    }
}
