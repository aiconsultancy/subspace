use gpui_kit::Task;
use subspace_api_client::{Error, documents::ProjectDocument};

#[derive(Default)]
pub(crate) struct Recent {
    pub(crate) result: Option<Result<Vec<ProjectDocument>, Error>>,
    pub(super) task: Option<Task<()>>,
}
