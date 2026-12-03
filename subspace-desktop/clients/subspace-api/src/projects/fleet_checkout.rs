use serde::Deserialize;

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ProjectRepositories {
    pub version: u32,
    #[serde(default)]
    pub supports_fleet_checkout: bool,
    pub items: Vec<ProjectRepository>,
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ProjectRepository {
    pub repository: String,
    #[serde(default)]
    pub fleet_checkout_enabled: bool,
}
