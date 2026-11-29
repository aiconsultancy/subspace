use super::{ALL_CAPS, Target, feed, in_channel, input, lines, sent};

#[test]
fn only_this_connections_echo_marks_the_line_as_sent_here() {
    let mut session = in_channel(ALL_CAPS);
    let out = input(&mut session, Target::Channel("#c".into()), "hello");
    let label = out.send[0].tag("label").unwrap();
    assert_eq!(sent(&out), ["PRIVMSG #c hello"]);
    assert!(lines(&out).is_empty());
    let echoes = feed(
        &mut session,
        &[
            "@msgid=other :subspace!u@h PRIVMSG #c hello",
            "@label=elsewhere :subspace!u@h PRIVMSG #c hello",
            &format!("@label={label};msgid=own :subspace!u@h PRIVMSG #c :server rewrite"),
        ],
    );
    let echoes = lines(&echoes);
    assert!(echoes.iter().all(|line| line.own && !line.highlight));
    assert!(!echoes[0].sent_here);
    assert!(!echoes[1].sent_here);
    assert!(echoes[2].sent_here);

    let restored: crate::model::Line =
        serde_json::from_str(&serde_json::to_string(echoes[2]).unwrap()).unwrap();
    assert!(!restored.sent_here);
    let query = feed(&mut session, &[":subspace!u@h PRIVMSG bob :to bob"]);
    assert_eq!(lines(&query)[0].buffer.target, Target::Query("bob".into()));
}

#[test]
fn a_labeled_multiline_echo_can_arrive_inside_a_response_batch() {
    let mut session = in_channel(ALL_CAPS);
    let out = input(&mut session, Target::Channel("#c".into()), "one\ntwo");
    let label = out.send[0].tag("label").unwrap();
    assert!(
        out.send[1..]
            .iter()
            .all(|message| message.tag("label").is_none())
    );
    let received = feed(
        &mut session,
        &[
            &format!("@label={label} :s BATCH +outer labeled-response"),
            "@batch=outer :subspace!u@h BATCH +inner draft/multiline #c",
            "@batch=inner :subspace!u@h PRIVMSG #c one",
            "@batch=inner :subspace!u@h PRIVMSG #c two",
            "@batch=outer :s BATCH -inner",
            ":s BATCH -outer",
        ],
    );
    let received = lines(&received);
    assert_eq!(received.len(), 1);
    assert_eq!(received[0].text, "one\ntwo");
    assert!(received[0].sent_here);
}
