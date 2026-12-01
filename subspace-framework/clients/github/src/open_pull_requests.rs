//! Minimal open pull request lookup, with bounded repository search batches.

use serde::Deserialize;
use serde_json::json;
use subspace_core::http::Error;

use crate::{
    Client,
    model::{ItemKind, OpenPr, OpenPullRequests, SECTIONS},
    scope, validate,
};

const MAX_PAGES: usize = 10;
const QUERY: &str = "query OpenPrs($query: String!, $after: String) {
  search(type: ISSUE, query: $query, first: 100, after: $after) {
    issueCount
    pageInfo { hasNextPage endCursor }
    nodes { ... on PullRequest { number url isDraft repository { nameWithOwner } } }
  }
}";

#[derive(Deserialize)]
struct Data {
    search: Search,
}
#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
struct Search {
    issue_count: usize,
    nodes: Vec<Option<RawPr>>,
    page_info: PageInfo,
}
#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
struct PageInfo {
    has_next_page: bool,
    end_cursor: Option<String>,
}
#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
struct RawPr {
    number: u32,
    url: String,
    is_draft: bool,
    repository: Repository,
}
#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
struct Repository {
    name_with_owner: String,
}

// qual:allow(coupling, oi) reason: "The shared Client owns GraphQL transport; this module keeps its bounded open-PR lookup together."
impl Client {
    /// Open pull requests in `repos`, batched within GitHub's search-query
    /// limit and paged up to 1,000 rows per batch. An empty list reads the
    /// account's PR sections instead. Repository keys are case-insensitive.
    // qual:api - App-owned Spaces consume this read through the Framework facade.
    pub fn open_pull_requests(
        &self,
        login: &str,
        repos: &[String],
    ) -> Result<OpenPullRequests, Error> {
        validate::check_login(login)?;
        let searches = searches(repos)?;
        let mut open = OpenPullRequests::default();
        for search in searches {
            self.open_pr_search(login, &search, &mut open)?;
        }
        Ok(open)
    }

    fn open_pr_search(
        &self,
        login: &str,
        search: &str,
        open: &mut OpenPullRequests,
    ) -> Result<(), Error> {
        let mut after: Option<String> = None;
        let mut read = 0;
        for _ in 0..MAX_PAGES {
            let data: Data = self.graphql(
                Some(login),
                QUERY,
                json!({"query":search,"after":after}),
                true,
            )?;
            read += data.search.nodes.len();
            for pr in data.search.nodes.into_iter().flatten() {
                open.insert(OpenPr {
                    repo: pr.repository.name_with_owner,
                    number: pr.number,
                    url: pr.url,
                    draft: pr.is_draft,
                });
            }
            if !data.search.page_info.has_next_page {
                open.truncated |= read < data.search.issue_count;
                return Ok(());
            }
            after = data.search.page_info.end_cursor;
            if after.is_none() {
                open.truncated = true;
                return Ok(());
            }
        }
        open.truncated = true;
        Ok(())
    }
}

fn searches(repos: &[String]) -> Result<Vec<String>, Error> {
    if repos.is_empty() {
        Ok(SECTIONS
            .iter()
            .filter(|section| section.kind == ItemKind::Pr && !section.repos_only)
            .map(|section| section.query.to_owned())
            .collect())
    } else {
        scope::searches("is:pr is:open", Some(repos))
    }
}
