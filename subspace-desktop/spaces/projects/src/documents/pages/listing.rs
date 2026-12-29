//! Paged reads for the document tree and title search.

use super::{Branches, is_open, read_branches};
use std::collections::HashSet;
use subspace_api_client::{Client, Error, documents::ProjectDocuments};

/// All of the project's documents, with their tree. A service that has no
/// nested pages gives the first page of a flat list.
pub(in crate::documents) fn read(
    client: &Client,
    project: &str,
    open: &HashSet<String>,
) -> Result<(ProjectDocuments, Option<Branches>), Error> {
    let mut list = client.search_project_documents(project, false, None, "")?;
    if !client.supports_document_nesting()? {
        return Ok((list, None));
    }
    extend_list(client, project, "", &mut list, usize::MAX)?;
    let branches = read_branches(client, project, Branches::new(), |page| is_open(page, open))?;
    Ok((list, Some(branches)))
}

/// Keep the pages already visible, even when a title search refreshes.
pub(super) fn extend_list(
    client: &Client,
    project: &str,
    title: &str,
    list: &mut ProjectDocuments,
    count: usize,
) -> Result<(), Error> {
    let mut seen = HashSet::new();
    while list.items.len() < count
        && let Some(cursor) = list.next_cursor.take().filter(|value| !value.is_empty())
    {
        if !seen.insert(cursor.clone()) {
            return Err(Error::InvalidResponse);
        }
        let next = client.search_project_documents(project, false, Some(&cursor), title)?;
        if next.version != list.version || next.can_change_references != list.can_change_references
        {
            return Err(Error::InvalidResponse);
        }
        list.items.extend(next.items);
        list.next_cursor = next.next_cursor;
    }
    Ok(())
}
