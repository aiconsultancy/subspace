//! Base document requests for a Subspace API that does not list the feature
//! returned by `Request::base_feature` in `/me`. When those servers are no longer
//! supported, delete this file, its tests and its call in
//! `Client::document_request`.

use super::requests::Request;
use crate::Error;

pub(super) fn translate(mut request: Request<'_>) -> Result<Request<'_>, Error> {
    request.path = path(&request)?;
    // Only the recent list asks for a number of rows. It had its own route.
    if request.query.iter().any(|(key, _)| key == "limit") {
        request.path.push("recent");
        request.query.clear();
    }
    // The other lists are always by title.
    request.query.retain(|(key, _)| key != "sort");
    for (key, _) in &mut request.query {
        if key == "query" {
            *key = "q".into();
        }
    }
    if let Some(body) = request.body.as_object_mut()
        && let Some(mut context) = body.remove("referenceContext")
    {
        body.insert("version".into(), context["version"].take());
    }
    Ok(request)
}

fn path<'a>(request: &Request<'a>) -> Result<Vec<&'a str>, Error> {
    Ok(match (&request.path[..], &request.project) {
        (["document-references", _, project], _) | (["documents"], Some(project)) => {
            vec!["projects", project, "documents"]
        }
        (["document-references", _, project, action], _) => {
            let action = match *action {
                "add" => "attach",
                "remove" => "detach",
                action => action,
            };
            vec!["projects", project, "documents", action]
        }
        (["documents", document], Some(project)) => {
            vec!["projects", project, "documents", document]
        }
        (["issues", issue, "issue-documents"], _) => vec!["issues", issue, "documents"],
        (["document-types"], _) => vec!["project-document-types"],
        (["document-types", id], _) => vec!["project-document-types", id],
        _ => return Err(Error::Unsupported),
    })
}
