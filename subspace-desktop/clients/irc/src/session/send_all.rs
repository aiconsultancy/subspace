//! `Command::SendAll`, `Command::SendAllTogether` and `Command::SendText`:
//! every line is checked before any is written, and only once registered.

use super::input::{Input, parse_input};
use super::{Output, Session, commands, send};
use crate::model::{BufferKey, Command, Event, LineKind, SendResult};

/// Why a `SendAll` waits for registration.
pub(super) const NOT_REGISTERED: &str = "Not connected yet. Your message is kept.";
/// Why a `SendText` has nothing to send.
pub(super) const EMPTY_TEXT: &str = "There is no text to send.";
/// Why a `SendAll` may have partly gone.
pub(super) const WRITE_FAILED: &str = "Connection lost while sending; some lines may have gone. Check the channel before sending again.";

enum SendLines<'a> {
    Separate(&'a [String]),
    Together(&'a [String], Option<&'a str>),
    Text(LiteralText<'a>),
}

/// A `SendText`'s text, never read as a command.
struct LiteralText<'a> {
    text: &'a str,
    action: bool,
    reply: Option<&'a str>,
}

pub(super) fn command(session: &mut Session, command: Command, out: &mut Output) {
    let (buffer, id, lines) = match &command {
        Command::SendAll { buffer, id, lines } => (buffer, *id, SendLines::Separate(lines)),
        Command::SendAllTogether {
            buffer,
            id,
            lines,
            reply_to,
        } => (buffer, *id, SendLines::Together(lines, reply_to.as_deref())),
        Command::SendText {
            buffer,
            id,
            text,
            action,
            reply_to,
        } => (
            buffer,
            *id,
            SendLines::Text(LiteralText {
                text,
                action: *action,
                reply: reply_to.as_deref(),
            }),
        ),
        _ => return,
    };
    send_all(session, buffer, id, lines, out);
}

/// Checked before written: the connection must be registered, and each line
/// is checked and prepared against its negotiated limits first. Only then
/// do all go to the connection; their local echoes and the success answer
/// follow a full write, an uncertain answer a failed one. Always answered
/// with [`Event::Sent`].
fn send_all(
    session: &mut Session,
    buffer: &BufferKey,
    id: u64,
    lines: SendLines<'_>,
    out: &mut Output,
) {
    let mut prepared = Output::default();
    let result = registered(session).and_then(|()| match lines {
        SendLines::Separate(lines) => prepare_all(session, buffer, lines, &mut prepared),
        SendLines::Together(lines, reply) => {
            prepare_together(session, buffer, lines, reply, &mut prepared)
        }
        SendLines::Text(text) => prepare_text(session, buffer, text, &mut prepared),
    });
    let sent = |result| Event::Sent {
        buffer: buffer.clone(),
        id,
        result,
    };
    match result {
        Ok(()) => {
            out.send.extend(prepared.send);
            out.written.extend(prepared.events);
            out.written.push(sent(SendResult::Written));
            out.unwritten
                .push(sent(SendResult::Uncertain(WRITE_FAILED.into())));
        }
        Err(error) => {
            commands::error_line(session, &buffer.target, error.clone(), out);
            out.event(sent(SendResult::Refused(error)));
        }
    }
}

/// Lines go only once the server welcomed us: before that, their checks
/// and echoes would use capabilities not yet agreed.
fn registered(session: &Session) -> Result<(), String> {
    match session.registered() {
        true => Ok(()),
        false => Err(NOT_REGISTERED.to_string()),
    }
}

/// Every line of a `SendAll`, prepared into `prepared`, or why
/// one cannot go.
fn prepare_all(
    session: &mut Session,
    buffer: &BufferKey,
    lines: &[String],
    prepared: &mut Output,
) -> Result<(), String> {
    lines.iter().try_for_each(|line| {
        let text = literal(line)?;
        send::check_draft(&text, send::batches(session))?;
        let messages = send::say(session, &buffer.target, LineKind::Privmsg, &text, prepared)?;
        prepared.send.extend(messages);
        Ok(())
    })
}

/// Literal text, never a command, checked and split as composer text is.
fn prepare_text(
    session: &mut Session,
    buffer: &BufferKey,
    LiteralText {
        text,
        action,
        reply,
    }: LiteralText<'_>,
    prepared: &mut Output,
) -> Result<(), String> {
    let text = text.trim_end_matches(['\r', '\n']);
    if text.is_empty() {
        return Err(EMPTY_TEXT.into());
    }
    let kind = match action {
        true => LineKind::Action,
        false => LineKind::Privmsg,
    };
    send::check_inline_text(text, send::batches(session) && !action)?;
    let messages = match reply {
        Some(root) => send::reply_as(session, &buffer.target, root, (kind, text), prepared)?,
        None => send::say(session, &buffer.target, kind, text, prepared)?,
    };
    prepared.send.extend(messages);
    Ok(())
}

fn literal(line: &str) -> Result<String, String> {
    match parse_input(line)? {
        Input::Say(text) => Ok(text),
        _ => Err("Send commands without attachments.".into()),
    }
}

/// The composer has already packed the upload references into whole lines.
/// Feed them into the normal multiline sender with the draft, then accept
/// its prepared output only if it contains one logical IRC message.
fn prepare_together(
    session: &mut Session,
    buffer: &BufferKey,
    lines: &[String],
    reply: Option<&str>,
    prepared: &mut Output,
) -> Result<(), String> {
    let line = literal(&lines.join("\n"))?;
    let messages = match reply {
        Some(root) => send::reply(session, &buffer.target, root, &line, prepared)?,
        None => {
            send::check_draft(&line, send::batches(session))?;
            send::say(session, &buffer.target, LineKind::Privmsg, &line, prepared)?
        }
    };
    prepared.send.extend(messages);
    let logical_messages = prepared
        .send
        .iter()
        .filter(|message| send::logical_start(message))
        .count();
    if logical_messages == 1 {
        if let Some(Event::Line(echo)) = prepared.events.first_mut() {
            echo.text = line;
            prepared.events.truncate(1);
        }
        Ok(())
    } else {
        Err("This server cannot send this message and its attachments together. Shorten the message and try again.".into())
    }
}
