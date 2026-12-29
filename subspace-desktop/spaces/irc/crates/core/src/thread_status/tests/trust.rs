//! Which progress notices the server vouches for, and how trusted and
//! untrusted notices count, live and from history.

use subspace_client_irc::{BufferKey, Event};

use super::{is_folded, joined, label, live, notice_from, progress, request, room, ship, status};
use crate::state::{AttentionKind, IrcState};
use crate::test_support::fixtures::{at, member, query};

#[test]
fn only_the_addressed_ships_server_account_is_trusted() {
    let mut state = joined(vec![ship(), member("nova", "")]);
    live(
        &mut state,
        [
            request(&room(), "first", 1),
            progress(&room(), "first", "tool", 2),
            notice_from(("nova", Some("nova")), &room(), "first", "completed", 3),
            notice_from(
                ("astra", Some("impostor")),
                &room(),
                "first",
                "completed",
                4,
            ),
            notice_from(("astra", None), &room(), "first", "completed", 5),
            progress(&room(), "unknown", "completed", 6),
            progress(&room(), "astra-first-2", "completed", 7),
        ],
    );
    assert!(is_folded(&state, &room(), "astra-first-2"));
    for id in [
        "nova-first-3",
        "astra-first-4",
        "astra-first-5",
        "astra-unknown-6",
        "astra-astra-first-2-7",
    ] {
        assert!(!is_folded(&state, &room(), id), "{id} stays a notice");
    }
    assert_eq!(
        label(&state, "first"),
        Some("Using a tool"),
        "none of them ended it"
    );
    assert_eq!(
        state.buffer(&room()).map(|held| held.unread),
        Some(5),
        "untrusted notices count as today"
    );
}

#[test]
fn a_request_without_an_addressee_or_a_notice_without_an_account_folds_nothing() {
    let mut unaddressed = joined(vec![ship()]);
    let mut plain = request(&room(), "first", 1);
    plain.text = "please handle first".into();
    live(
        &mut unaddressed,
        [plain, progress(&room(), "first", "tool", 2)],
    );
    assert!(!is_folded(&unaddressed, &room(), "astra-first-2"));
    assert_eq!(label(&unaddressed, "first"), None);

    let mut unvouched = joined(vec![member("astra", "+")]);
    live(
        &mut unvouched,
        [
            request(&room(), "first", 1),
            notice_from(("astra", None), &room(), "first", "tool", 2),
        ],
    );
    assert!(
        !is_folded(&unvouched, &room(), "astra-first-2"),
        "a notice without an account tag"
    );
    assert_eq!(label(&unvouched, "first"), None);

    let mut mentioned = joined(vec![ship()]);
    let mut at_mention = request(&room(), "first", 1);
    at_mention.text = "@astra please handle first".into();
    live(
        &mut mentioned,
        [at_mention, progress(&room(), "first", "tool", 2)],
    );
    assert!(
        is_folded(&mentioned, &room(), "astra-first-2"),
        "@nick addresses too"
    );
}

#[test]
fn explicit_mentions_and_bare_leading_nicks_address_their_accounts() {
    for (text, astra, nova) in [
        (
            "On behalf of Test Person (GPT-6): ASTRA, please ask @nova",
            true,
            false,
        ),
        ("[on behalf of Mira] astra: please ask @nova", true, false),
        (
            "On behalf of Mira (GPT-6): @astra and @nova please help",
            true,
            true,
        ),
        ("On behalf of Mira: astra, please help", false, false),
        ("On behalf of Mira (): astra, please help", false, false),
        ("On behalf of Mira (GPT-6) astra, please help", false, false),
        (
            "On behalf of Mira (GPT-6): see https://example.org/astra",
            false,
            false,
        ),
        ("Could you check this, @ASTRA?", true, false),
        ("Thanks, @astra. Could you check this?", true, false),
        ("@astra. Please ask @nova to confirm.", true, false),
        ("astra: Please ask @nova to confirm.", true, false),
        ("astra, please ask @nova to confirm.", true, false),
        (
            "Could you check https://social.example.com/@nova, @astra?",
            true,
            false,
        ),
        ("See https://social.example.com/@astra.", false, false),
        ("Ask (@astra) or wait for @ASTRA.", true, false),
        ("Compare @astra and @nova.", true, true),
        ("@astra and @nova, please check the release.", true, true),
        ("Contact pilot@astra.example.", false, false),
    ] {
        let mut state = joined(vec![ship(), member("nova", "")]);
        let mut line = request(&room(), "first", 1);
        line.text = text.into();
        live(
            &mut state,
            [
                line,
                progress(&room(), "first", "tool", 2),
                notice_from(("nova", Some("nova")), &room(), "first", "completed", 3),
            ],
        );
        assert_eq!(is_folded(&state, &room(), "astra-first-2"), astra, "{text}");
        assert_eq!(is_folded(&state, &room(), "nova-first-3"), nova, "{text}");
    }
}

#[test]
fn trusted_progress_never_counts_or_notifies_but_a_lookalike_does() {
    let private = query("astra");
    let mut state = joined(vec![ship(), member("nova", "")]);
    state.apply(Event::Line(request(&private, "direct", 1)), at(30));
    let trusted = state.apply(Event::Line(progress(&private, "direct", "tool", 2)), at(30));
    assert_eq!(trusted, None);
    assert_eq!(state.buffer(&private).map(|held| held.unread), Some(0));
    assert_eq!(label_in(&state, &private, "direct"), Some("Using a tool"));
    let lookalike = notice_from(
        ("astra", Some("impostor")),
        &private,
        "direct",
        "completed",
        3,
    );
    let attention = state.apply(Event::Line(lookalike), at(30));
    assert_eq!(
        attention.map(|attention| attention.kind),
        Some(AttentionKind::Query)
    );
    assert_eq!(state.buffer(&private).map(|held| held.unread), Some(1));
    assert_eq!(label_in(&state, &private, "direct"), Some("Using a tool"));
}

fn label_in(state: &IrcState, buffer: &BufferKey, request: &str) -> Option<&'static str> {
    status(state, buffer, request).map(|shown| shown.label)
}

#[test]
fn attributed_requests_keep_lookalikes_and_dont_notify_for_trusted_progress() {
    let mut state = joined(vec![ship()]);
    let mut ask = request(&room(), "first", 1);
    ask.text = "On behalf of Test Person (GPT-6): astra, please help".into();
    live(&mut state, [ask]);
    let mut trusted = progress(&room(), "first", "tool", 2);
    trusted.highlight = true;
    trusted.text = "subspace: Progress: tool".into();
    assert_eq!(state.apply(Event::Line(trusted), at(2)), None);
    assert_eq!(state.buffer(&room()).unwrap().unread, 0);
    assert!(is_folded(&state, &room(), "astra-first-2"));

    let impostor = notice_from(("astra", Some("other")), &room(), "first", "completed", 3);
    let mut untagged = progress(&room(), "first", "tool", 4);
    untagged.client_tags.clear();
    untagged.text = "subspace: Progress: tool".into();
    let missing = notice_from(("astra", None), &room(), "first", "completed", 5);
    live(&mut state, [impostor, untagged, missing]);
    assert_eq!(state.buffer(&room()).unwrap().unread, 3);
    assert_eq!(label(&state, "first"), Some("Using a tool"));
}

#[test]
fn history_progress_is_taken_out_of_unread_as_it_folds() {
    let mut state = joined(vec![member("astra", "+")]);
    state.apply(
        Event::ReadMarker {
            buffer: room(),
            time: at(0),
        },
        at(0),
    );
    let mut ask = request(&room(), "first", 1);
    ask.text = "On behalf of Test Person (GPT-6): astra, please help".into();
    state.apply(
        Event::History {
            buffer: room(),
            lines: vec![
                ask,
                progress(&room(), "first", "tool", 2),
                notice_from(("nova", Some("nova")), &room(), "first", "completed", 3),
            ],
            complete: true,
        },
        at(30),
    );
    assert_eq!(
        state.buffer(&room()).map(|held| held.unread),
        Some(1),
        "the agent's progress folds; the lookalike counts"
    );
    assert!(is_folded(&state, &room(), "astra-first-2"));
    assert!(!is_folded(&state, &room(), "nova-first-3"));
    state.apply(
        Event::Members {
            buffer: room(),
            members: vec![ship(), member("nova", "")],
        },
        at(31),
    );
    assert_eq!(state.buffer(&room()).map(|held| held.unread), Some(1));
    assert_eq!(label(&state, "first"), Some("Using a tool"));
}
