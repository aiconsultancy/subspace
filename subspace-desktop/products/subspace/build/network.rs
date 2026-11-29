use std::env;
use std::fs;
use std::io;
use std::path::{Path, PathBuf};
use std::process::{Command, ExitStatus};

const HELPER_OVERRIDE: &str = "SUBSPACE_EMBEDDED_NETWORK_HELPER";
const BUILD_HELPER: &str = "SUBSPACE_BUILD_EMBEDDED_NETWORK";
const OUTPUT_NAME: &str = "embedded-network";
const BUILD_SCRIPT: &str = "../../scripts/build-network-helper.sh";
const EMBEDDED_VALUE: &str = "Some(include_bytes!(\"embedded-network\"))";

enum Source {
    Prebuilt(PathBuf),
    Build,
    Omitted,
}

pub(super) fn embed(manifest: &Path, output: &Path) -> io::Result<()> {
    println!("cargo:rerun-if-env-changed={HELPER_OVERRIDE}");
    println!("cargo:rerun-if-env-changed={BUILD_HELPER}");
    let value = prepare(source(), manifest, &output.join(OUTPUT_NAME))?;
    fs::write(
        output.join("embedded_network.rs"),
        format!("const EMBEDDED_NETWORK: Option<&[u8]> = {value};\n"),
    )
}

fn source() -> Source {
    if let Some(helper) = env::var_os(HELPER_OVERRIDE) {
        Source::Prebuilt(PathBuf::from(helper))
    } else if env::var_os(BUILD_HELPER).is_some_and(|value| value == "1") {
        Source::Build
    } else {
        Source::Omitted
    }
}

fn prepare(source: Source, manifest: &Path, binary: &Path) -> io::Result<&'static str> {
    match source {
        Source::Prebuilt(path) => copy_helper(path, binary).map(|()| EMBEDDED_VALUE),
        Source::Build => build_helper(manifest, binary).map(|()| EMBEDDED_VALUE),
        Source::Omitted => Ok("None"),
    }
}

fn copy_helper(source: PathBuf, binary: &Path) -> io::Result<()> {
    let source = source.canonicalize()?;
    rerun_if_changed(&source);
    fs::copy(source, binary)?;
    Ok(())
}

fn build_helper(manifest: &Path, binary: &Path) -> io::Result<()> {
    rerun_if_changed(&manifest.join(BUILD_SCRIPT));
    rerun_if_changed(&manifest.join("network-helper"));
    let target = env::var("TARGET").map_err(io::Error::other)?;
    let status = Command::new("bash")
        .current_dir(manifest)
        .arg(BUILD_SCRIPT)
        .arg(target)
        .arg(binary)
        .status()?;
    verify_status(status)
}

fn verify_status(status: ExitStatus) -> io::Result<()> {
    if !status.success() {
        return Err(io::Error::other(format!(
            "the network helper build failed ({status})"
        )));
    }
    Ok(())
}

fn rerun_if_changed(path: &Path) {
    println!("cargo:rerun-if-changed={}", path.display());
}
