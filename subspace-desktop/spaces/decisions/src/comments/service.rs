//! How the Space reads and writes comments, reads who can be mentioned
//! and follows decision hints: the signed-in account's Subspace API, or a
//! test's stand-in.

use std::sync::Arc;

use subspace_api_client::Error;
use subspace_api_client::decision_comments::DecisionCommentError;
use subspace_api_client::decision_updates::DecisionUpdates;
use subspace_api_client::mentions::MentionCandidate;
use subspace_api_client::model::{DecisionComment, Page};

use crate::load::{self, Lease};

/// What to read.
#[derive(Clone, Debug, PartialEq, Eq)]
pub(crate) enum Read {
    Roots {
        decision: String,
        cursor: Option<String>,
    },
    Replies {
        decision: String,
        root: String,
        cursor: Option<String>,
    },
}

/// What to write.
#[derive(Clone, Debug, PartialEq, Eq)]
pub(crate) enum Write {
    Post {
        decision: String,
        body: String,
        parent: Option<String>,
    },
    Edit {
        decision: String,
        comment: String,
        version: i64,
        body: String,
    },
    Delete {
        decision: String,
        comment: String,
        version: i64,
    },
}

type Lookup =
    Arc<dyn Fn(&str, &str, Option<&Lease>) -> Result<DecisionComment, Error> + Send + Sync>;
type ReadComments =
    Arc<dyn Fn(&Read, Option<&Lease>) -> Result<Page<DecisionComment>, Error> + Send + Sync>;
type WriteComment = Arc<
    dyn Fn(&Write, Option<&Lease>) -> Result<Option<DecisionComment>, DecisionCommentError>
        + Send
        + Sync,
>;
type ReadPeople = Arc<dyn Fn(&str, Option<&Lease>) -> Option<Vec<MentionCandidate>> + Send + Sync>;
type FollowDecisions = Arc<dyn Fn(&str, Option<&Lease>) -> Option<DecisionUpdates> + Send + Sync>;

/// How the Space reads and writes comments and hears about changes made
/// elsewhere; tests replace it.
#[derive(Clone)]
pub(crate) struct Service {
    pub(crate) read: ReadComments,
    pub(crate) lookup: Lookup,
    pub(crate) write: WriteComment,
    pub(crate) people: ReadPeople,
    /// Follows a project's decision hints; none without an update stream.
    pub(crate) follow: FollowDecisions,
}

impl Service {
    /// The signed-in account's Subspace API.
    pub(crate) fn api() -> Self {
        Self {
            lookup: Arc::new(|decision, id, lease| {
                let item = load::bound_client(lease)?.decision_comment(decision, id)?;
                still_signed_in(lease).map_err(|_| Error::SignInNeeded)?;
                Ok(item)
            }),
            read: Arc::new(|read, lease| {
                let client = load::bound_client(lease)?;
                let page = match read {
                    Read::Roots { decision, cursor } => {
                        client.decision_comments(decision, cursor.as_deref())
                    }
                    Read::Replies {
                        decision,
                        root,
                        cursor,
                    } => client.decision_comment_replies(decision, root, cursor.as_deref()),
                }?;
                still_signed_in(lease).map_err(|_| Error::SignInNeeded)?;
                Ok(page)
            }),
            write: Arc::new(|write, lease| {
                let client = load::bound_client(lease).map_err(|_| DecisionCommentError::SignIn)?;
                send(&client, write)
            }),
            people: Arc::new(|project, lease| {
                let people = load::bound_client(lease)
                    .ok()?
                    .mention_candidates(project)
                    .ok()?;
                still_signed_in(lease).ok().map(|()| people)
            }),
            follow: Arc::new(|project, lease| {
                load::bound_client(lease)
                    .ok()?
                    .follow_decisions([project.to_owned()].into())
            }),
        }
    }
}

fn send(
    client: &subspace_api_client::Client,
    write: &Write,
) -> Result<Option<DecisionComment>, DecisionCommentError> {
    match write {
        Write::Post {
            decision,
            body,
            parent,
        } => client
            .post_decision_comment(decision, body, parent.as_deref())
            .map(Some),
        Write::Edit {
            decision,
            comment,
            version,
            body,
        } => client
            .edit_decision_comment(decision, comment, *version, body)
            .map(Some),
        Write::Delete {
            decision,
            comment,
            version,
        } => client
            .delete_decision_comment(decision, comment, *version)
            .map(|()| None),
    }
}

fn still_signed_in(lease: Option<&Lease>) -> Result<(), ()> {
    if lease.is_some_and(Lease::moved) {
        Err(())
    } else {
        Ok(())
    }
}
