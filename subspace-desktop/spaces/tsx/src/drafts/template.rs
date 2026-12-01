//! What a new draft starts from: a minimal panel, a copy of the system
//! monitor, or the sources of an installed signed package.

use std::collections::BTreeSet;

use serde_json::{Value, json};

use super::names::RelPath;

/// A new draft's files, `nsh.json` aside: the draft writes its own.
pub(crate) struct Start {
    /// The panel's name, as the navigator shows it.
    pub(crate) title: String,
    /// The host capabilities it declares.
    pub(crate) host: Vec<String>,
    pub(crate) files: Vec<(RelPath, String)>,
}

/// Which template a new draft starts from.
#[derive(Clone, Copy, Debug, PartialEq, Eq, serde::Deserialize, serde::Serialize)]
#[serde(rename_all = "snake_case")]
pub(crate) enum Template {
    Minimal,
    SystemMonitor,
    /// A WGSL shader panel: one `shade(uv)` with uniforms and `nsh.time`.
    Shader,
}

const TSCONFIG: &str = include_str!("../../../../tsx-spaces/system-monitor/tsconfig.json");
const THEME: &str = include_str!("../../../../tsx-spaces/system-monitor/theme.json");

const MINIMAL_APP: &str = r#"import { mount, Text, View } from "nsh";

// A TSX Space draws one content pane. The host draws the Space's name, so
// the panel has no heading; text starts at the host's text edge.
function Panel() {
  return (
    <View class="gap-2 py-3 px-(--text-edge)">
      <Text class="text-sm">Hello from a TSX draft.</Text>
    </View>
  );
}

mount(Panel);
"#;

const MINIMAL_TEST: &str = r#"import { expect, open, test } from "nsh/test";

test("shows its greeting", async () => {
  const app = await open("../App.tsx", { width: 600, height: 400, platform: "macos" });
  expect(app.shows("text:Hello from a TSX draft.")).toBe(true);
});
"#;

const SHADER_APP: &str = r##"import { lifecycle, mount, reduceMotion, Shader, Text, View } from "nsh";

// A WGSL fragment function: the colour of each point of the box, with uv
// from 0 to 1 from the top left. It reads its uniforms and nsh.time, the
// seconds since the shader appeared. A shader draws only while its view is
// in sight, and with `paused` its clock stands still.
const WAVES = `
struct Uniforms {
  tint: vec4f,
  speed: f32,
}

fn shade(uv: vec2f) -> vec4f {
  let t = nsh.time * uniforms.speed;
  let wave = 0.5 + 0.5 * sin(uv.x * 6.2832 + t) * cos(uv.y * 3.1416 - t * 0.5);
  let fade = smoothstep(0.0, 0.2, uv.y) * smoothstep(1.0, 0.8, uv.y);
  return vec4f(uniforms.tint.rgb * (0.35 + 0.65 * wave), uniforms.tint.a * fade);
}
`;

function Panel() {
  // Still when the person asks for less motion, or while the window is
  // not the one in use. The host draws nothing while the Space is hidden.
  const still = () => reduceMotion() || lifecycle() !== "active";
  return (
    <View class="gap-3 py-3 px-(--text-edge)">
      <Text class="text-xs font-medium text-muted-foreground">A WGSL shader</Text>
      <Shader
        testID="waves"
        source={WAVES}
        uniforms={{ tint: "#4f8cff", speed: 1.5 }}
        paused={still()}
        style={{ height: 160, borderRadius: 8 }}
      />
      <Text class="text-sm text-muted-foreground">{still() ? "Paused" : "Moving"}</Text>
    </View>
  );
}

mount(Panel);
"##;

const SHADER_TEST: &str = r#"import { expect, open, test } from "nsh/test";

test("shows the shader and stands still for reduced motion", async () => {
  const app = await open("../App.tsx", { width: 600, height: 400, platform: "macos", reducedMotion: true });
  expect(app.shows("id:waves")).toBe(true);
  expect(app.shows("text:Paused")).toBe(true);
});
"#;

/// The system monitor's files, as the repository ships them.
const SYSTEM_MONITOR: [(&str, &str); 11] = [
    (
        "App.tsx",
        include_str!("../../../../tsx-spaces/system-monitor/App.tsx"),
    ),
    (
        "src/App.tsx",
        include_str!("../../../../tsx-spaces/system-monitor/src/App.tsx"),
    ),
    (
        "src/chart.tsx",
        include_str!("../../../../tsx-spaces/system-monitor/src/chart.tsx"),
    ),
    (
        "src/model.ts",
        include_str!("../../../../tsx-spaces/system-monitor/src/model.ts"),
    ),
    (
        "src/monitor.ts",
        include_str!("../../../../tsx-spaces/system-monitor/src/monitor.ts"),
    ),
    (
        "tests/app.test.tsx",
        include_str!("../../../../tsx-spaces/system-monitor/tests/app.test.tsx"),
    ),
    (
        "tests/fixtures.ts",
        include_str!("../../../../tsx-spaces/system-monitor/tests/fixtures.ts"),
    ),
    (
        "tests/model.test.ts",
        include_str!("../../../../tsx-spaces/system-monitor/tests/model.test.ts"),
    ),
    (
        "NOTICE",
        include_str!("../../../../tsx-spaces/system-monitor/NOTICE"),
    ),
    (
        "licenses/LICENSE-SYSMON",
        include_str!("../../../../tsx-spaces/system-monitor/licenses/LICENSE-SYSMON"),
    ),
    ("theme.json", THEME),
];

impl Template {
    pub(crate) fn start(self) -> Start {
        match self {
            Self::Minimal => panel("New panel", MINIMAL_APP, MINIMAL_TEST),
            Self::Shader => panel("Shader panel", SHADER_APP, SHADER_TEST),
            Self::SystemMonitor => Start {
                title: "System monitor draft".into(),
                host: crate::grant::Identity::all_host_names(),
                files: files(
                    &SYSTEM_MONITOR
                        .iter()
                        .copied()
                        .chain([("tsconfig.json", TSCONFIG)])
                        .collect::<Vec<_>>(),
                ),
            },
        }
    }
}

/// A one-file panel titled `title`, with its test, that asks for no host
/// capability.
fn panel(title: &str, app: &str, test: &str) -> Start {
    Start {
        title: title.into(),
        host: Vec::new(),
        files: files(&[
            ("App.tsx", app),
            ("tests/app.test.tsx", test),
            ("tsconfig.json", TSCONFIG),
            ("theme.json", THEME),
        ]),
    }
}

fn files(list: &[(&str, &str)]) -> Vec<(RelPath, String)> {
    list.iter()
        .filter_map(|(path, text)| Some((RelPath::parse(path).ok()?, (*text).to_owned())))
        .collect()
}

/// The `nsh.json` of the draft `app_id`, which starts from `start`.
pub(crate) fn manifest(app_id: &str, start: &Start) -> String {
    let manifest: Value = json!({
        "name": start.title,
        "id": app_id,
        "version": "0.1.0",
        "build": 1,
        "minRuntime": "0.6.0",
        "theme": "theme.json",
        "capabilities": { "host": start.host },
    });
    let mut text = serde_json::to_string_pretty(&manifest).unwrap_or_default();
    text.push('\n');
    text
}

/// The file a fork runs. A signed package's entry is not in its wire format,
/// so a fork starts from the draft's default entry.
const FORK_ENTRY: &str = "App.tsx";

/// The sources of a signed package, from its source map: each file it was
/// built from, as written, with the host capabilities it declares. Files
/// outside the project, such as nsh's own modules, are left out. A fork
/// needs `App.tsx` at the top of those sources, or it would have no entry
/// to run, so it is refused rather than declared a success.
pub(crate) fn from_package(
    name: &str,
    source_map: &str,
    host: Vec<String>,
) -> Result<Start, String> {
    let mut files = package_sources(source_map)?;
    if !files
        .iter()
        .any(|(path, _)| path.components() == [FORK_ENTRY])
    {
        return Err(format!(
            "This package's sources have no {FORK_ENTRY} at their top level, so a fork would have no entry to run. Fork a package whose entry is {FORK_ENTRY}."
        ));
    }
    files.push((RelPath::parse("tsconfig.json")?, TSCONFIG.to_owned()));
    files.push((RelPath::parse("theme.json")?, THEME.to_owned()));
    Ok(Start {
        title: format!("{name} (fork)"),
        host,
        files,
    })
}

/// The project files a package's source map holds, each with its text. A
/// source is a path relative to its entry's folder, so `./` is dropped.
/// Files outside the project, such as nsh's own modules or a path with
/// `..`, are left out, and a path listed twice keeps its first entry.
pub(crate) fn package_sources(source_map: &str) -> Result<Vec<(RelPath, String)>, String> {
    let map: Value = serde_json::from_str(source_map)
        .map_err(|_| "The package's source map cannot be read.".to_owned())?;
    let sources = map["sources"]
        .as_array()
        .map(Vec::as_slice)
        .unwrap_or_default();
    let contents = map["sourcesContent"]
        .as_array()
        .map(Vec::as_slice)
        .unwrap_or_default();
    let mut seen = BTreeSet::new();
    let mut files = Vec::new();
    for (path, text) in sources.iter().zip(contents.iter()) {
        let (Some(path), Some(text)) = (path.as_str().and_then(source_path), text.as_str()) else {
            continue;
        };
        if is_project_file(&path) && seen.insert(path.clone()) {
            files.push((path, text.to_owned()));
        }
    }
    if files.is_empty() {
        return Err("The package carries no sources to view or fork.".into());
    }
    Ok(files)
}

/// Whether a package source is a project file a draft keeps. The draft
/// writes its own manifest and build configuration.
fn is_project_file(path: &RelPath) -> bool {
    !path.is(super::MANIFEST)
        && !path.is("tsconfig.json")
        && !path.is("theme.json")
        && crate::guard::check_path(path).is_ok()
}

/// A source's path in the project: its parts without `.` or empty ones.
/// An absolute path, a `..` part or any name a draft refuses gives none.
fn source_path(source: &str) -> Option<RelPath> {
    if source.starts_with('/') {
        return None;
    }
    let parts: Vec<&str> = source
        .split('/')
        .filter(|part| !part.is_empty() && *part != ".")
        .collect();
    RelPath::parse(&parts.join("/")).ok()
}

#[cfg(test)]
mod tests {
    use serde_json::json;

    use crate::drafts::RelPath;

    use super::{from_package, package_sources};

    fn source_map(sources: &[&str]) -> String {
        let contents: Vec<String> = sources.iter().map(|path| format!("// {path}")).collect();
        json!({
            "version": 3,
            "sources": sources,
            "sourcesContent": contents,
            "names": [],
            "mappings": "AAAA",
        })
        .to_string()
    }

    fn names(files: &[(RelPath, String)]) -> Vec<String> {
        files.iter().map(|(path, _)| path.to_string()).collect()
    }

    #[test]
    fn dot_slash_sources_are_kept_as_their_project_paths() {
        let files = package_sources(&source_map(&["./App.tsx", "./src/view.tsx"])).unwrap();
        assert_eq!(names(&files), ["App.tsx", "src/view.tsx"]);
    }

    #[test]
    fn escaping_absolute_and_repeated_sources_are_not_kept_twice() {
        let files = package_sources(&source_map(&[
            "../outside.ts",
            "/abs.ts",
            "src/../x.ts",
            "./App.tsx",
            "App.tsx",
        ]))
        .unwrap();
        assert_eq!(names(&files), ["App.tsx"]);
    }

    #[test]
    fn a_fork_runs_an_app_at_the_top_of_the_sources() {
        let start = from_package(
            "Monitor",
            &source_map(&["./App.tsx", "./src/view.tsx"]),
            vec!["subspace.system.facts".into()],
        )
        .unwrap();
        let files = names(&start.files);
        assert!(files.contains(&"App.tsx".to_owned()), "{files:?}");
        assert!(files.contains(&"src/view.tsx".to_owned()), "{files:?}");
        assert_eq!(start.host, ["subspace.system.facts"]);
    }

    #[test]
    fn a_fork_without_a_top_level_app_is_refused_with_the_reason() {
        let Err(reason) = from_package(
            "Nested",
            &source_map(&["Entry.tsx", "../App.tsx"]),
            Vec::new(),
        ) else {
            panic!("a fork with no App.tsx at the top must be refused");
        };
        assert!(reason.contains("App.tsx"), "{reason}");
        assert!(reason.contains("entry"), "{reason}");
    }

    #[test]
    fn the_package_view_still_shows_a_package_with_another_entry() {
        let files = package_sources(&source_map(&["./Entry.tsx"])).unwrap();
        assert_eq!(names(&files), ["Entry.tsx"]);
    }
}
