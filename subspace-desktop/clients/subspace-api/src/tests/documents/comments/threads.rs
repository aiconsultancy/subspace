use super::{
    DOCUMENT, Exchange, FEATURE, REPLY, ROOT, SHARED, capability, comments_path, json, run, thread,
};

#[test]
fn one_comment_is_read_by_its_id() {
    for service in SHARED {
        let mut exchanges = capability(service, &[FEATURE]);
        let path = format!("/documents/{DOCUMENT}/comments/{REPLY}");
        exchanges.push(Exchange::get(path, &[], thread(REPLY, Some(ROOT))));
        run(service, exchanges, |client| {
            let reply = client.document_comment(DOCUMENT, REPLY).unwrap();
            assert_eq!(reply.id, REPLY);
            assert_eq!(reply.parent_comment_id.as_deref(), Some(ROOT));
        });
    }
}

#[test]
fn threads_are_read_whole() {
    for service in SHARED {
        let mut exchanges = capability(service, &[FEATURE]);
        let mut root = thread(ROOT, None);
        root["hasReplies"] = json!(true);
        let alone = thread("00000000-0000-4000-8000-000000000013", None);
        let replies = format!("/documents/{DOCUMENT}/comments/{ROOT}/replies");
        exchanges.extend([
            Exchange::get(
                comments_path(),
                &[("limit", "50")],
                json!({"items":[root],"nextCursor":"roots"}),
            ),
            Exchange::get(
                comments_path(),
                &[("limit", "50"), ("cursor", "roots")],
                json!({"items":[alone]}),
            ),
            Exchange::get(
                replies,
                &[("limit", "50")],
                json!({"items":[thread(REPLY, Some(ROOT))]}),
            ),
        ]);
        run(service, exchanges, |client| {
            let threads = client.document_threads(DOCUMENT).unwrap();
            let counts: Vec<_> = threads.iter().map(|t| t.comments().count()).collect();
            assert_eq!(counts, [2, 1]);
            assert_eq!(threads[0].replies[0].id, REPLY);
        });
    }
}
