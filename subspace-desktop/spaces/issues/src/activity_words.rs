use subspace_api_client::model::{ActivityActor, ActivityActorType, ActivityKind, LastActivity};

pub(crate) fn summary(activity: Option<&LastActivity>, age: &str) -> String {
    let mut summary = activity.map_or_else(|| "Created".into(), change);
    if let Some(actor) = activity.and_then(|entry| actor_name(entry.actor())) {
        summary.push_str(" · ");
        summary.push_str(&actor);
    }
    if !age.is_empty() {
        summary.push_str(" · ");
        summary.push_str(age);
    }
    summary
}

pub(crate) fn actor_name(actor: &ActivityActor) -> Option<String> {
    let name = actor
        .person()
        .map(|person| person.display_name.as_str())
        .or_else(|| actor.label())
        .filter(|name| !name.is_empty());
    match (actor.kind(), name) {
        (ActivityActorType::Agent, Some(name)) => Some(match actor.person() {
            Some(person) if person.on_behalf_of.is_some() => person.attribution(),
            _ => format!("{name} (agent)"),
        }),
        (ActivityActorType::Agent, None) => Some("Agent".into()),
        (ActivityActorType::Integration, None) => Some("Integration".into()),
        (ActivityActorType::System, None) => Some("System".into()),
        (_, name) => name.map(str::to_owned),
    }
}

pub(crate) fn change(activity: &LastActivity) -> String {
    let phrase = match activity.kind() {
        ActivityKind::IssueCreated => "Created",
        ActivityKind::IssueMoved => "Moved to another project",
        ActivityKind::IssueStateDerived => "Tracker status changed",
        ActivityKind::IssueArchived => "Archived",
        ActivityKind::IssueUnarchived => "Unarchived",
        ActivityKind::IssueRelationAdded => "Relation added",
        ActivityKind::IssueRelationRemoved => "Relation removed",
        ActivityKind::CommentCreated => "Comment added",
        ActivityKind::CommentEdited => "Comment edited",
        ActivityKind::CommentDeleted => "Comment deleted",
        ActivityKind::ThreadResolved => "Thread resolved",
        ActivityKind::ThreadUnresolved => "Thread reopened",
        ActivityKind::DocumentsReferenced => "Document linked",
        ActivityKind::DocumentsUnreferenced => "Document unlinked",
        ActivityKind::GithubPrLinked => "Pull request linked",
        ActivityKind::GithubMergeCompleted => "Pull request merged",
        ActivityKind::DecisionLogged => "Decision logged",
        ActivityKind::ReviewSubmitted => "Review submitted",
        ActivityKind::EvidenceAdded => "Evidence added",
        ActivityKind::EvidenceEdited if activity.added_media_id().is_some() => {
            "Evidence screenshot added"
        }
        ActivityKind::EvidenceEdited if activity.removed_media_id().is_some() => {
            "Evidence screenshot removed"
        }
        ActivityKind::EvidenceEdited => "Evidence edited",
        ActivityKind::EvidenceRemoved => "Evidence removed",
        ActivityKind::ItemCreated => "Checklist item added",
        ActivityKind::ItemEdited => "Checklist item edited",
        ActivityKind::ItemCompleted => "Checklist item completed",
        ActivityKind::ItemReopened => "Checklist item reopened",
        ActivityKind::ItemRemoved => "Checklist item removed",
        ActivityKind::ItemMoved => "Checklist item moved",
        ActivityKind::ListCreated => "Checklist added",
        ActivityKind::ListRenamed => "Checklist renamed",
        ActivityKind::ListRemoved => "Checklist removed",
        ActivityKind::ListMoved => "Checklist moved",
        ActivityKind::ListItemsCompleted => {
            return activity.completed_item_count().map_or_else(
                || "Checklist items completed".into(),
                |count| format!("{count} checklist items completed"),
            );
        }
        _ => "Updated",
    };
    phrase.into()
}
