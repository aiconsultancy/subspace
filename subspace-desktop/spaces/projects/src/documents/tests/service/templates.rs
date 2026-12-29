//! The templates that a new document can start from.

use serde_json::{Value, json};

use super::{Reply, Stored, page};

impl Stored {
    /// Keeps a template of a project, or of the organisation without one.
    pub(crate) fn template(&mut self, id: &str, project: Option<&str>, kind: Option<&str>) {
        let home = project.map_or_else(
            || json!({"kind": "organisation"}),
            |project| json!({"kind": "project", "projectId": project}),
        );
        self.templates.push(json!({
            "id": id, "home": home, "title": format!("Template {id}"), "documentTypeId": kind,
            "version": 1, "archivedAt": null, "updatedAt": "2026-12-18T10:00:00Z",
            "canManage": false
        }));
    }

    pub(super) fn answer_templates(&self, query: &str) -> Reply {
        if self.templates_fail {
            return (503, json!({"detail": "Try again later."}));
        }
        let applies = |row: &&Value| {
            let project = row["home"]["projectId"].as_str();
            project.is_none_or(|project| query.contains(&format!("homeId={project}")))
        };
        let rows: Vec<_> = self.templates.iter().filter(applies).cloned().collect();
        page(&rows, query)
    }

    /// Why a new document cannot start from what it names.
    pub(super) fn template_refusal(&self, body: &Value) -> Option<Reply> {
        let id = body.get("templateId")?;
        let known = self.templates.iter().any(|row| row["id"] == *id);
        let errors = json!({"errors": {"templateId": ["Choose another template."]}});
        (!known).then_some((400, errors))
    }
}
