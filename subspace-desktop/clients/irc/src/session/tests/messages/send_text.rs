//! `Command::SendText`: literal text split as composer text is, answered
//! with a correlated `Sent` once written.
use super::super::Output;
use super::{ALL_CAPS, PLAIN_CAPS, Target, buffer, command, in_channel, lines, sent};
use crate::model::{Command, Event, LineKind, SendResult};
use crate::session::Session;
use crate::session::send_all::{NOT_REGISTERED, WRITE_FAILED};

fn send_text(session: &mut Session, text: &str, action: bool, reply_to: Option<&str>) -> Output {
    command(
        session,
        Command::SendText {
            buffer: buffer(Target::Channel("#c".into())),
            id: 9,
            text: text.into(),
            action,
            reply_to: reply_to.map(str::to_owned),
        },
    )
}

fn answer_in(events: &[Event]) -> Option<&SendResult> {
    events.iter().find_map(|event| match event {
        Event::Sent { id: 9, result, .. } => Some(result),
        _ => None,
    })
}

fn assert_written(out: &Output) {
    assert_eq!(answer_in(&out.events), None, "nothing before the write");
    assert_eq!(answer_in(&out.written), Some(&SendResult::Written));
    assert_eq!(
        answer_in(&out.unwritten),
        Some(&SendResult::Uncertain(WRITE_FAILED.into()))
    );
}

#[test]
fn a_leading_slash_is_sent_literally() {
    let out = send_text(
        &mut in_channel(ALL_CAPS),
        "/api/v1/me is returning 500",
        false,
        None,
    );
    assert_eq!(sent(&out), ["PRIVMSG #c :/api/v1/me is returning 500"]);
    assert_written(&out);
}

#[test]
fn a_leading_double_slash_keeps_both_slashes() {
    let out = send_text(&mut in_channel(ALL_CAPS), "// TODO", false, None);
    assert_eq!(sent(&out), ["PRIVMSG #c :// TODO"]);
    assert_written(&out);
}

#[test]
fn long_text_without_multiline_goes_as_several_lines_echoed_after_the_write() {
    let text = "word ".repeat(200);
    let out = send_text(&mut in_channel(PLAIN_CAPS), text.trim_end(), false, None);
    let privmsgs = out.send.iter().filter(|m| m.command == "PRIVMSG").count();
    assert!(privmsgs > 1, "split into {privmsgs} lines");
    assert!(lines(&out).is_empty(), "no echo before the write");
    assert!(
        out.written
            .iter()
            .any(|event| matches!(event, Event::Line(line) if line.own))
    );
    assert_written(&out);
}

#[test]
fn several_lines_without_multiline_go_as_several_messages() {
    let out = send_text(&mut in_channel(PLAIN_CAPS), "one\ntwo\nthree", false, None);
    assert_eq!(
        sent(&out),
        ["PRIVMSG #c one", "PRIVMSG #c two", "PRIVMSG #c three"]
    );
    assert_written(&out);
}

#[test]
fn an_action_is_sent_as_ctcp_action() {
    let out = send_text(&mut in_channel(PLAIN_CAPS), "waves", true, None);
    assert_eq!(sent(&out), ["PRIVMSG #c :\u{1}ACTION waves\u{1}"]);
    let echo = out.written.iter().find_map(|event| match event {
        Event::Line(line) => Some(line),
        _ => None,
    });
    assert_eq!(echo.map(|line| line.kind), Some(LineKind::Action));
    assert_written(&out);
}

#[test]
fn a_reply_tags_the_logical_message_even_when_it_is_split() {
    let text = "word ".repeat(200);
    let out = send_text(
        &mut in_channel(PLAIN_CAPS),
        text.trim_end(),
        false,
        Some("root"),
    );
    assert!(out.send.len() > 1);
    assert!(
        out.send
            .iter()
            .all(|message| message.tag("+draft/reply") == Some("root"))
    );
    assert_written(&out);
}

#[test]
fn empty_text_is_refused() {
    let out = send_text(&mut in_channel(ALL_CAPS), "\n", false, None);
    assert!(out.send.is_empty());
    assert!(matches!(
        answer_in(&out.events),
        Some(SendResult::Refused(_))
    ));
}

#[test]
fn before_the_welcome_the_send_is_refused() {
    let mut config = super::config();
    config.sasl = None;
    let mut session = Session::new(config, crate::session::Carry::default());
    session.start(super::now());
    let out = send_text(&mut session, "hello", false, None);
    assert!(out.send.is_empty());
    assert_eq!(
        answer_in(&out.events),
        Some(&SendResult::Refused(NOT_REGISTERED.into()))
    );
}
