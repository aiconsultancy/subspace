//! The tracker's reads: the caller, initiatives and fleets, projects and
//! their workflow states, issues and their groups, decisions, comments,
//! relations and pull requests. NETT answers from its own routes.
use crate::model::{
    self, Comment, IssueDetail, IssueGroups, IssueListItem, Me, Page, Project, Relation,
    WorkflowState,
};
use crate::search_cache::{self, Cache, Restored, Source};
use crate::{
    Backend, Client, DecisionQuery, Error, IssueQuery, ListQuery, PageRequest, backend, nett, query,
};
use std::collections::{HashMap, HashSet};

// qual:allow(coupling, oi) reason: "The tracker's reads are one concern of the client, kept apart from its construction and transport in lib.rs."
impl Client {
    pub fn me(&self) -> Result<Me, Error> {
        if self.backend == Backend::Nett {
            return self.nett_me();
        }
        self.get(&["me"], &[])
    }

    /// Initiative memberships of the current caller. Read each assigned fleet
    /// whose details were not included. The shared initiative catalogue
    /// retries missing details with backoff.
    pub fn member_initiatives(&self) -> Result<Vec<model::MemberInitiative>, Error> {
        if self.backend == Backend::Nett
            && !self.nett_serves(backend::Feature::InitiativeChannels)?
        {
            return self.nett_initiatives();
        }
        let mut items: Vec<model::MemberInitiative> = if self.backend == Backend::Nett {
            // NETT pages its initiatives with channels; Subspace API returns them all.
            self.nett_all(&["me", "initiatives"], &[])?
                .into_iter()
                .map(|mut item| {
                    nett::wire::label_initiative(&mut item);
                    serde_json::from_value(item)
                })
                .collect::<Result<_, _>>()
                .map_err(|_| Error::InvalidResponse)?
        } else {
            let page: Page<model::MemberInitiative> = self.get(&["me", "initiatives"], &[])?;
            page.items
        };
        resolve_membership_fleets(&mut items, |id| self.fleet(id).ok());
        Ok(items)
    }

    /// One fleet by ID or slug.
    pub fn fleet(&self, id: &str) -> Result<model::Fleet, Error> {
        if !self.serves(backend::Feature::InitiativeChannels) {
            return Err(Error::NotFound);
        }
        self.get(&["fleets", id], &[])
    }

    pub fn projects(&self, page: &PageRequest) -> Result<Page<Project>, Error> {
        if self.backend == Backend::Nett {
            return self.nett_teams(page);
        }
        let mut parameters = page.parameters(query::MAX_LIST_PAGE_SIZE)?;
        parameters.push(("includeArchived".into(), "true".into()));
        self.get(&["projects"], &parameters)
    }

    /// Read all project pages and reject a cursor that repeats.
    pub fn all_projects(&self) -> Result<Vec<Project>, Error> {
        let mut request = PageRequest {
            limit: query::MAX_LIST_PAGE_SIZE,
            cursor: None,
        };
        let mut projects = vec![];
        let mut cursors = HashSet::new();
        loop {
            let page = self.projects(&request)?;
            projects.extend(page.items);
            let Some(cursor) = page.next_cursor else {
                return Ok(projects);
            };
            if !cursors.insert(cursor.clone()) {
                return Err(Error::InvalidResponse);
            }
            request.cursor = Some(cursor);
        }
    }

    pub fn workflow_states(
        &self,
        project: &str,
        page: &PageRequest,
    ) -> Result<Page<WorkflowState>, Error> {
        if self.backend == Backend::Nett {
            return self.nett_workflow_states(project);
        }
        self.get(
            &["projects", project, "workflow-states"],
            &page.parameters(query::MAX_LIST_PAGE_SIZE)?,
        )
    }

    pub fn issue_groups(&self, query: &ListQuery) -> Result<IssueGroups, Error> {
        let cache = Cache::for_client(self, Source::Issues);
        let groups: IssueGroups = self.get(&["issues", "groups"], &query.grouped_parameters()?)?;
        if let Some(cache) = cache {
            publish_issues(&cache, groups.groups.iter().flat_map(|group| &group.items));
        }
        Ok(groups)
    }

    pub(crate) fn count_groups(
        &self,
        parameters: &[(String, String)],
    ) -> Result<IssueGroups, Error> {
        self.get(&["issues", "groups"], parameters)
    }

    pub fn issue_group_page(
        &self,
        query: &ListQuery,
        group: &model::IssueGroup,
        cursor: Option<&str>,
    ) -> Result<Page<IssueListItem>, Error> {
        let cache = Cache::for_client(self, Source::Issues);
        let page: Page<IssueListItem> =
            self.get(&["issues"], &query.continuation_parameters(group, cursor)?)?;
        if let Some(cache) = cache {
            publish_issues(&cache, &page.items);
        }
        Ok(page)
    }

    pub fn issues(&self, query: &IssueQuery) -> Result<Page<IssueListItem>, Error> {
        let cache = Cache::for_client(self, Source::Issues);
        let page: Page<IssueListItem> = self.get(&["issues"], &query.parameters()?)?;
        if let Some(cache) = cache {
            publish_issues(&cache, &page.items);
        }
        Ok(page)
    }

    pub fn issue(&self, reference: &str) -> Result<IssueDetail, Error> {
        let cache = Cache::for_client(self, Source::Issues);
        let result: Result<IssueDetail, Error> = self.get(&["issues", reference], &[]);
        if let Some(cache) = cache {
            match &result {
                Ok(detail) => {
                    if let Some(children) = &detail.children {
                        publish_issues(&cache, &children.items);
                    }
                    cache.publish([(
                        search_cache::issue(&detail.fields, detail.description.as_deref()),
                        Some(detail),
                    )]);
                }
                Err(error) => cache.remove_missing(&reference.to_ascii_uppercase(), error),
            }
        }
        result
    }

    pub fn cached_issue(&self, reference: &str) -> Option<Restored<IssueDetail>> {
        Cache::for_client(self, Source::Issues)?.read(&reference.to_ascii_uppercase())
    }

    pub fn decisions(
        &self,
        query: &DecisionQuery,
        page: &PageRequest,
    ) -> Result<Page<model::DecisionListItem>, Error> {
        let cache = Cache::for_client(self, Source::Decisions);
        let page: Page<model::DecisionListItem> = if self.backend == Backend::Nett {
            self.nett_decisions(query, page)?
        } else {
            self.get(&["decisions"], &query.parameters(page)?)?
        };
        if let Some(cache) = cache {
            cache.publish(page.items.iter().map(|item| {
                (
                    search_cache::decision(item, None),
                    None::<&model::DecisionDetail>,
                )
            }));
        }
        Ok(page)
    }

    /// Observes whether the connected Subspace API returns decision identifiers.
    /// An empty list is inconclusive, so callers may check again later.
    pub fn supports_decision_identifiers(&self) -> Result<bool, Error> {
        if self.backend != Backend::Subspace {
            return Ok(false);
        }
        #[derive(serde::Deserialize)]
        struct Identifier {
            identifier: Option<String>,
        }
        let sample: Page<Identifier> = self.get(&["decisions"], &[("limit".into(), "1".into())])?;
        self.current()?;
        Ok(sample.items.iter().any(|item| {
            item.identifier
                .as_deref()
                .is_some_and(subspace_framework::contracts::decisions::is_identifier)
        }))
    }

    pub fn decision(&self, id: &str) -> Result<model::DecisionDetail, Error> {
        let cache = Cache::for_client(self, Source::Decisions);
        let result = if self.backend == Backend::Nett {
            self.nett_decision(id)
        } else {
            self.get(&["decisions", id], &[])
        };
        if let Some(cache) = cache {
            match &result {
                Ok(detail) => cache.publish([(
                    search_cache::decision(&detail.item, Some(detail)),
                    Some(detail),
                )]),
                Err(error) => cache.remove_missing(id, error),
            }
        }
        result
    }

    pub fn cached_decision(&self, id: &str) -> Option<Restored<model::DecisionDetail>> {
        Cache::for_client(self, Source::Decisions)?.read(id)
    }

    pub fn decision_revisions(
        &self,
        id: &str,
        page: &PageRequest,
    ) -> Result<Page<model::DecisionRevision>, Error> {
        self.get(
            &["decisions", id, "revisions"],
            &page.parameters(query::MAX_DECISION_PAGE_SIZE)?,
        )
    }

    pub fn decision_revision(
        &self,
        id: &str,
        revision: &str,
    ) -> Result<model::DecisionRevisionDetail, Error> {
        self.get(&["decisions", id, "revisions", revision], &[])
    }

    pub fn comments(&self, reference: &str, page: &PageRequest) -> Result<Page<Comment>, Error> {
        self.get(
            &["issues", reference, "comments"],
            &page.parameters(query::MAX_COMMENT_PAGE_SIZE)?,
        )
    }

    pub fn replies(
        &self,
        reference: &str,
        root: &str,
        page: &PageRequest,
    ) -> Result<Page<Comment>, Error> {
        self.get(
            &["issues", reference, "comments", root, "replies"],
            &page.parameters(query::MAX_COMMENT_PAGE_SIZE)?,
        )
    }

    pub fn relations(&self, reference: &str, page: &PageRequest) -> Result<Page<Relation>, Error> {
        self.get(
            &["issues", reference, "relations"],
            &page.parameters(query::MAX_RELATION_PAGE_SIZE)?,
        )
    }

    pub fn pull_requests(
        &self,
        reference: &str,
        page: &PageRequest,
    ) -> Result<Page<model::PullRequest>, Error> {
        if self.backend == Backend::Nett {
            return self.nett_pull_requests(reference, page);
        }
        self.get(
            &["issues", reference, "pull-requests"],
            &page.parameters(query::MAX_RELATION_PAGE_SIZE)?,
        )
    }
}

impl crate::reference::IssueResolver for Client {
    type Issue = IssueDetail;
    type Error = Error;
    fn resolve(&self, reference: &str) -> Result<IssueDetail, Error> {
        self.issue(reference)
    }
}

fn resolve_membership_fleets(
    items: &mut [model::MemberInitiative],
    mut read_fleet: impl FnMut(&str) -> Option<model::Fleet>,
) {
    let mut fleets = HashMap::new();
    for fleet in items.iter().filter_map(|item| item.fleet.as_ref()) {
        fleets
            .entry(fleet.id.clone())
            .or_insert_with(|| Some(fleet.clone()));
    }
    let mut resolve = |id: &String| {
        fleets
            .entry(id.clone())
            .or_insert_with(|| read_fleet(id))
            .clone()
    };
    for item in items {
        if item.fleet.is_none() {
            item.fleet = item.fleet_id.as_ref().and_then(&mut resolve);
        }
        let primary = item.fleet.as_ref().map(|fleet| &fleet.id);
        item.additional_fleets = item
            .assigned_fleet_ids()
            .iter()
            .filter(|id| Some(*id) != primary)
            .filter_map(&mut resolve)
            .collect();
    }
}

fn publish_issues<'a>(cache: &Cache, items: impl IntoIterator<Item = &'a IssueListItem>) {
    cache.publish(items.into_iter().map(|item| {
        (
            search_cache::issue(&item.fields, None),
            None::<&IssueDetail>,
        )
    }));
}
