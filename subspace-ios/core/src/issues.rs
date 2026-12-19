//! Read-only issue shapes for the Swift Issues service.
use crate::{
    Cancellation, run_blocking,
    services::{IssuesClient, ServiceError, service_error},
};
use std::{
    collections::HashSet,
    sync::{Arc, atomic::Ordering},
};
use subspace_api_client::{ListQuery, PageRequest, model};
use subspace_issues_core::model::Tab;

#[derive(uniffi::Enum)]
pub enum CoreIssueTab {
    MyIssues,
    Active,
    Backlog,
    All,
}

#[derive(uniffi::Record)]
pub struct CoreIssueFilters {
    pub tab: CoreIssueTab,
    pub project: Option<String>,
    pub state_kind: Option<String>,
    pub assigned_to_me: bool,
    pub search: String,
    pub include_archived: bool,
}

impl CoreIssueFilters {
    fn query(&self) -> ListQuery {
        let tab = match self.tab {
            CoreIssueTab::MyIssues => Tab::MyIssues,
            CoreIssueTab::Active => Tab::Active,
            CoreIssueTab::Backlog => Tab::Backlog,
            CoreIssueTab::All => Tab::All,
        };
        let mut query = ListQuery::new(tab.spec().list)
            .project(self.project.as_deref())
            .search(&self.search)
            .include_archived(self.include_archived);
        if self.assigned_to_me && !matches!(self.tab, CoreIssueTab::MyIssues) {
            query = query.assignee(Some("me"));
        }
        if let Some(kind) = &self.state_kind {
            query = query.state_types(&[kind]);
        }
        query
    }
}

#[derive(uniffi::Record)]
pub struct CoreIssuePerson {
    pub user_id: String,
    pub display_name: String,
    pub is_former_member: bool,
    pub kind: String,
    pub acted_for_display_name: Option<String>,
}

impl From<model::Person> for CoreIssuePerson {
    fn from(person: model::Person) -> Self {
        Self {
            user_id: person.user_id,
            display_name: person.display_name,
            is_former_member: person.is_former_member,
            kind: person.kind,
            acted_for_display_name: person.on_behalf_of.map(|person| person.display_name),
        }
    }
}

#[derive(uniffi::Record)]
pub struct CoreIssueState {
    pub id: String,
    pub name: String,
    pub kind: String,
}
impl From<model::StateSummary> for CoreIssueState {
    fn from(state: model::StateSummary) -> Self {
        Self {
            id: state.id,
            name: state.name,
            kind: state.kind,
        }
    }
}

#[derive(uniffi::Record)]
pub struct CoreIssueLabel {
    pub id: String,
    pub name: String,
    pub color: String,
}

#[derive(uniffi::Record)]
pub struct CoreIssueItem {
    pub id: String,
    pub identifier: String,
    pub project_id: String,
    pub project_key: String,
    pub kind: String,
    pub title: String,
    pub summary: Option<String>,
    pub state: CoreIssueState,
    pub assignee: Option<CoreIssuePerson>,
    pub owner: Option<CoreIssuePerson>,
    pub priority: i32,
    pub labels: Vec<CoreIssueLabel>,
    pub parent_id: Option<String>,
    pub updated_at: String,
    pub version: i64,
    pub comment_count: i32,
}
impl From<model::IssueFields> for CoreIssueItem {
    fn from(fields: model::IssueFields) -> Self {
        Self {
            id: fields.id,
            identifier: fields.identifier,
            project_id: fields.project_id,
            project_key: fields.project_key,
            kind: fields.kind,
            title: fields.title,
            summary: fields.summary,
            state: fields.state.into(),
            assignee: fields.assignee.map(Into::into),
            owner: fields.owner.map(Into::into),
            priority: fields.priority,
            labels: fields
                .labels
                .into_iter()
                .map(|label| CoreIssueLabel {
                    id: label.id,
                    name: label.name,
                    color: label.color,
                })
                .collect(),
            parent_id: fields.parent_id,
            updated_at: fields.updated_at,
            version: fields.version,
            comment_count: fields.comment_count,
        }
    }
}

#[derive(uniffi::Record)]
pub struct CoreIssueGroup {
    pub key: String,
    pub state_type: String,
    pub total: u32,
    pub rows: Vec<CoreIssueItem>,
    pub next_cursor: Option<String>,
}
fn group_key(group: &model::IssueGroup) -> &str {
    group.state_id.as_deref().unwrap_or(&group.state_type)
}
impl From<model::IssueGroup> for CoreIssueGroup {
    fn from(group: model::IssueGroup) -> Self {
        Self {
            key: group_key(&group).to_owned(),
            state_type: group.state_type,
            total: group.count,
            rows: group
                .items
                .into_iter()
                .map(|item| item.fields.into())
                .collect(),
            next_cursor: group.next_cursor,
        }
    }
}

#[derive(uniffi::Record)]
pub struct CoreIssuePage {
    pub group_key: String,
    pub items: Vec<CoreIssueItem>,
    pub next_cursor: Option<String>,
}

#[derive(uniffi::Record)]
pub struct CoreIssueReference {
    pub id: String,
    pub identifier: String,
    pub title: String,
    pub state: CoreIssueState,
}

#[derive(uniffi::Record)]
pub struct CoreIssueComment {
    pub id: String,
    pub issue_id: String,
    pub parent_comment_id: Option<String>,
    pub body: String,
    pub version: i64,
    pub author: CoreIssuePerson,
    pub created_at: String,
}
impl From<model::Comment> for CoreIssueComment {
    fn from(comment: model::Comment) -> Self {
        Self {
            id: comment.id,
            issue_id: comment.issue_id,
            parent_comment_id: comment.parent_comment_id,
            body: comment.body,
            version: comment.version,
            author: comment.actual_author.into(),
            created_at: comment.created_at,
        }
    }
}

#[derive(uniffi::Record)]
pub struct CoreIssueDetail {
    pub fields: CoreIssueItem,
    pub description: Option<String>,
    pub parent: Option<CoreIssueReference>,
    pub comments: Vec<CoreIssueComment>,
}

const MAX_CACHED_GROUPS: usize = 256;

fn cache_group_descriptors(
    cache: &crate::services::GroupDescriptorCache,
    project: &Option<String>,
    groups: &[model::IssueGroup],
) {
    let Ok(mut guard) = cache.lock() else {
        return;
    };
    guard.retain(|(cached_project, _), _| cached_project != project);
    if guard.len().saturating_add(groups.len()) > MAX_CACHED_GROUPS {
        guard.clear();
    }
    for group in groups {
        let mut descriptor = group.clone();
        descriptor.items.clear();
        descriptor.next_cursor = None;
        descriptor.count = 0;
        guard.insert(
            (project.clone(), group_key(&descriptor).to_owned()),
            descriptor,
        );
    }
}

#[uniffi::export]
impl IssuesClient {
    pub async fn list_issues(
        &self,
        filters: CoreIssueFilters,
        cancellation: Arc<Cancellation>,
    ) -> Result<Vec<CoreIssueGroup>, ServiceError> {
        let client = Arc::clone(&self.client);
        let cached_groups = Arc::clone(&self.cached_groups);
        run_blocking(cancellation, move || {
            let project = filters.project.clone();
            Ok(client
                .issue_groups(&filters.query())
                .map(|groups| {
                    cache_group_descriptors(&cached_groups, &project, &groups.groups);
                    groups.groups.into_iter().map(Into::into).collect()
                })
                .map_err(service_error))
        })
        .await
        .map_err(|_| ServiceError::Unknown)?
    }

    pub async fn issue_page(
        &self,
        filters: CoreIssueFilters,
        group_key: String,
        cursor: Option<String>,
        cancellation: Arc<Cancellation>,
    ) -> Result<CoreIssuePage, ServiceError> {
        let client = Arc::clone(&self.client);
        let cached_groups = Arc::clone(&self.cached_groups);
        let pending = Arc::clone(&cancellation);
        run_blocking(cancellation, move || {
            Ok((|| {
                let query = filters.query();
                let cached = cached_groups.lock().ok().and_then(|guard| {
                    guard
                        .get(&(filters.project.clone(), group_key.clone()))
                        .cloned()
                });
                let from_cache = cached.is_some();
                let group = match cached {
                    Some(group) => group,
                    None => {
                        let groups = client.issue_groups(&query).map_err(service_error)?;
                        cache_group_descriptors(&cached_groups, &filters.project, &groups.groups);
                        let Some(found) = groups
                            .groups
                            .into_iter()
                            .find(|group| self::group_key(group) == group_key)
                        else {
                            return Err(ServiceError::NotFound);
                        };
                        found
                    }
                };
                if pending.cancelled.load(Ordering::SeqCst) {
                    return Err(ServiceError::Unknown);
                }
                let mut page = client
                    .issue_group_page(&query, &group, cursor.as_deref())
                    .map_err(service_error)?;
                if from_cache && page.items.is_empty() && page.next_cursor.is_none() {
                    if pending.cancelled.load(Ordering::SeqCst) {
                        return Err(ServiceError::Unknown);
                    }
                    let groups = client.issue_groups(&query).map_err(service_error)?;
                    cache_group_descriptors(&cached_groups, &filters.project, &groups.groups);
                    let Some(fresh) = groups
                        .groups
                        .into_iter()
                        .find(|candidate| self::group_key(candidate) == group_key)
                    else {
                        return Err(ServiceError::NotFound);
                    };
                    let selector_changed = if filters.project.is_some() {
                        fresh.state_id != group.state_id
                    } else {
                        fresh.state_type != group.state_type
                    };
                    if selector_changed {
                        if pending.cancelled.load(Ordering::SeqCst) {
                            return Err(ServiceError::Unknown);
                        }
                        page = client
                            .issue_group_page(&query, &fresh, cursor.as_deref())
                            .map_err(service_error)?;
                    }
                }
                Ok(CoreIssuePage {
                    group_key,
                    items: page
                        .items
                        .into_iter()
                        .map(|item| item.fields.into())
                        .collect(),
                    next_cursor: page.next_cursor,
                })
            })())
        })
        .await
        .map_err(|_| ServiceError::Unknown)?
    }

    pub async fn issue_detail(
        &self,
        reference: String,
        cancellation: Arc<Cancellation>,
    ) -> Result<CoreIssueDetail, ServiceError> {
        let client = Arc::clone(&self.client);
        let pending = Arc::clone(&cancellation);
        run_blocking(cancellation, move || {
            Ok((|| {
                let detail = client.issue(&reference).map_err(service_error)?;
                let mut page = PageRequest::default();
                page.limit = 200;
                let mut comments = Vec::new();
                let mut cursors = HashSet::new();
                loop {
                    if pending.cancelled.load(Ordering::SeqCst) {
                        return Err(ServiceError::Unknown);
                    }
                    let answer = client.comments(&reference, &page).map_err(service_error)?;
                    comments.extend(answer.items.into_iter().map(Into::into));
                    let Some(cursor) = answer.next_cursor else {
                        break;
                    };
                    if !cursors.insert(cursor.clone()) || cursors.len() > 1000 {
                        return Err(ServiceError::Unknown);
                    }
                    page.cursor = Some(cursor);
                }
                Ok(CoreIssueDetail {
                    fields: detail.fields.into(),
                    description: detail.description,
                    parent: detail.parent.map(|parent| CoreIssueReference {
                        id: parent.id,
                        identifier: parent.identifier,
                        title: parent.title,
                        state: parent.state.into(),
                    }),
                    comments,
                })
            })())
        })
        .await
        .map_err(|_| ServiceError::Unknown)?
    }
}
