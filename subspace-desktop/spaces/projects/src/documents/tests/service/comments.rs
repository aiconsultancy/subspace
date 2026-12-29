//! The comments on the service's document, and who follows it.

use serde_json::{Value, json};

use super::{
    DOCUMENT, Reply, Stored,
    replies::{page, person},
};

pub(crate) struct ServiceComment {
    pub(crate) id: String,
    pub(crate) parent: Option<String>,
    pub(crate) author: &'static str,
    pub(crate) body: String,
    pub(crate) version: u32,
    pub(crate) deleted: bool,
    pub(crate) resolved: bool,
    pub(crate) passage: Value,
}

/// What a service with document comments keeps of them.
#[derive(Default)]
pub(crate) struct ServiceComments {
    pub(crate) all: Vec<ServiceComment>,
    pub(crate) followed: bool,
    pub(crate) unavailable: bool,
}

impl ServiceComments {
    /// Someone comments on the document.
    pub(crate) fn root(
        &mut self,
        id: &str,
        author: &'static str,
        body: &str,
    ) -> &mut ServiceComment {
        self.push(id, None, author, body)
    }

    pub(crate) fn reply(&mut self, id: &str, root: &str, author: &'static str, body: &str) {
        self.push(id, Some(root.to_owned()), author, body);
    }

    fn push(
        &mut self,
        id: &str,
        parent: Option<String>,
        author: &'static str,
        body: &str,
    ) -> &mut ServiceComment {
        self.all.push(ServiceComment {
            id: id.to_owned(),
            parent,
            author,
            body: body.to_owned(),
            version: 1,
            deleted: false,
            resolved: false,
            passage: Value::Null,
        });
        self.all.last_mut().unwrap()
    }

    pub(crate) fn get(&mut self, id: &str) -> &mut ServiceComment {
        let mut all = self.all.iter_mut();
        all.find(|comment| comment.id == id).unwrap()
    }

    fn json(&self, comment: &ServiceComment) -> Value {
        let mut replies = self.all.iter();
        let replied = replies.any(|reply| reply.parent.as_ref() == Some(&comment.id));
        let mut author = person(comment.author);
        author["isFormerMember"] = json!(false);
        author["kind"] = json!(if comment.author == "Engineer" {
            "agent"
        } else {
            "human"
        });
        json!({
            "id": comment.id, "documentId": DOCUMENT, "parentCommentId": comment.parent,
            "passage": comment.passage, "body": comment.body, "version": comment.version,
            "actualAuthor": author, "createdAt": "2026-12-22T09:40:00Z",
            "editedAt": (comment.version > 1).then_some("2026-12-22T10:00:00Z"),
            "deletedAt": comment.deleted.then_some("2026-12-22T10:00:00Z"),
            "resolved": comment.resolved, "resolvedBy": null, "resolvedAt": null,
            "replyCount": u32::from(replied), "hasReplies": replied, "mentions": []
        })
    }

    fn list(&self, root: Option<&str>, query: &str) -> Reply {
        if self.unavailable {
            return (503, json!({"detail": "Try again later."}));
        }
        let all = self.all.iter();
        let listed = all.filter(|comment| comment.parent.as_deref() == root);
        page(
            &listed.map(|comment| self.json(comment)).collect::<Vec<_>>(),
            query,
        )
    }

    fn post(&mut self, body: &Value) -> Reply {
        let id = format!("comment-{}", self.all.len() + 1);
        let parent = body["parentCommentId"].as_str().map(str::to_owned);
        let text = body["body"].as_str().unwrap();
        self.push(&id, parent, "Ada", text).passage = body["passage"].clone();
        self.followed = true;
        (201, self.json(self.all.last().unwrap()))
    }

    fn change(&mut self, action: &str, body: &Value) -> Reply {
        let (id, action) = action.split_once('/').unwrap_or((action, ""));
        let comment = self.get(id);
        if body["version"] != json!(comment.version) {
            return (409, json!({"detail": "Someone else changed this comment."}));
        }
        match action {
            "" => comment.body = body["body"].as_str().unwrap().to_owned(),
            "delete" => comment.deleted = true,
            _ => comment.resolved = body["resolved"].as_bool().unwrap(),
        }
        comment.version += 1;
        let id = id.to_owned();
        let changed = self.all.iter().find(|comment| comment.id == id);
        (200, self.json(changed.unwrap()))
    }
}

impl Stored {
    /// Answers for the comments and the subscription, if it has comments and
    /// `action` is about them.
    pub(super) fn answer_comments(
        &mut self,
        method: &str,
        action: &str,
        query: &str,
        body: &Value,
    ) -> Option<Reply> {
        let about = action.strip_prefix("/comments");
        let about = about.or((action == "/subscription").then_some(""))?;
        let comments = self.comments.as_mut()?;
        let about = about.trim_start_matches('/');
        if method == "GET" {
            if let Some(item) = comments.all.iter().find(|item| item.id == about) {
                return Some((200, comments.json(item)));
            }
            return Some(comments.list(about.strip_suffix("/replies"), query));
        }
        if let Some(refusal) = self.refusal.take() {
            return Some(refusal);
        }
        if action == "/subscription" {
            comments.followed = body["subscribed"].as_bool().unwrap();
            return Some((200, self.subscription()));
        }
        if self.archived {
            return Some((409, json!({"detail": "This document is archived."})));
        }
        self.commented += 1;
        Some(if about.is_empty() {
            comments.post(body)
        } else {
            comments.change(about, body)
        })
    }

    pub(super) fn subscription(&self) -> Value {
        let comments = self.comments.as_ref();
        comments.map_or(
            Value::Null,
            |comments| json!({"subscribed": comments.followed, "explicitChoice": false}),
        )
    }
}
