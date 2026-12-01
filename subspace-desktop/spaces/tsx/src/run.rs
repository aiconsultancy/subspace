//! Runs one verified package, or one built draft, in an nsh `AppView`: the
//! grant set on its bundle, the host channel answering the granted tiers,
//! the Subspace theme, and errors reported back to the Space as they
//! happen.

use std::cell::{Cell, RefCell};
use std::rc::Rc;
use std::sync::Once;

use gpui_kit::{App, AppContext as _, Context, Entity, Window};

use crate::TsxSpaces;
use nsh_engine::{App as NshApp, HostChannel};
use nsh_platform_gpui::{AppOptions, AppView, Appearance, AssetBase};
use serde_json::json;
use subspace_framework::dashboard::{Tokens, workspace};
use subspace_tsx_system::Tier;

use crate::drafts::Draft;
use crate::drafts::DraftLock;
use crate::grant::Identity;
use crate::host::{self, Watch};
use crate::store::{Paths, Verified};
use crate::toolchain::Built;

mod runtime_log;

/// What to run: a signed package as verified, or a draft as built.
pub(crate) struct Launch {
    pub(crate) title: String,
    pub(crate) identity: Identity,
    /// The hash of what runs: a changed package or bundle restarts.
    pub(crate) sha256: String,
    pub(crate) bundle: nsh_engine::Bundle,
    pub(crate) assets: Option<std::path::PathBuf>,
    /// The draft whose diagnostics are batched off the UI thread.
    log: Option<Draft>,
    /// A draft remains locked from its final identity check through load.
    draft_lock: Option<DraftLock>,
}

impl Launch {
    // qual:allow(dry, boilerplate) reason: "The verified package stays in the store, which accepts it after a launch; the launch takes its own copy of what it runs."
    pub(crate) fn package(verified: &Verified) -> Self {
        Self {
            title: verified.name.clone(),
            identity: verified.identity.clone(),
            sha256: verified.sha256.clone(),
            bundle: verified.bundle.clone(),
            assets: Some(verified.assets.clone()),
            log: None,
            draft_lock: None,
        }
    }

    /// A draft's bundle, from its JS source, declaring only the host names
    /// in its manifest: whatever else its build asks for, it gets nothing.
    pub(crate) fn draft(draft: &Draft, built: Built) -> Result<Self, String> {
        let names: Vec<&str> = built
            .identity
            .declared
            .iter()
            .map(|tier| tier.host_name())
            .collect();
        let mut bundle = nsh_engine::Bundle::source(built.source.clone());
        bundle.source_map = built.source_map.map(Into::into);
        bundle.app_id = Some(built.identity.app_id.clone());
        bundle.policy.declared = Some(nsh_engine::parse_capabilities(
            &json!({ "host": names }).to_string(),
        )?);
        Ok(Self {
            title: draft.title.clone(),
            identity: built.identity.clone(),
            sha256: built.sha256,
            bundle,
            assets: None,
            log: Some(draft.clone()),
            draft_lock: Some(built._lock),
        })
    }
}

/// A package running in the content pane.
pub(crate) struct Running {
    /// The app it runs.
    pub(crate) app_id: String,
    /// The install whose state and capabilities this view uses.
    pub(crate) install: String,
    /// The package hash it runs.
    pub(crate) sha256: String,
    /// The declared host channel set the view was configured to serve.
    pub(crate) declared: Vec<Tier>,
    pub(crate) view: Entity<AppView>,
    pub(crate) granted: Vec<Tier>,
    channel: HostChannel,
    /// The last fatal error, which stops the package.
    pub(crate) failure: Rc<RefCell<Option<String>>>,
    accepts_errors: Rc<Cell<bool>>,
    runtime_log: Option<runtime_log::Writer>,
    watch: Option<Watch>,
}

static UI_SETS: Once = Once::new();

/// Starts `launch` with only `granted`.
pub(crate) fn start(
    mut launch: Launch,
    granted: Vec<Tier>,
    paths: &Paths,
    window: &mut Window,
    cx: &mut Context<TsxSpaces>,
) -> Result<Running, String> {
    let _draft_lock = launch.draft_lock.take();
    UI_SETS.call_once(|| nsh_platform_gpui::set_ui_sets(vec![nsh_base::registry()]));
    let bundle = granted_bundle(&launch.bundle, &granted)?;
    let channel = HostChannel::default();
    host::hub(cx).serve(&channel, &granted);
    let options = options(&launch, paths, &channel);
    let view = cx.new(|cx| AppView::new(options, window, cx));
    let failure = Rc::new(RefCell::new(None));
    let slot = failure.clone();
    let accepts_errors = Rc::new(Cell::new(true));
    let active = accepts_errors.clone();
    let space = cx.entity().downgrade();
    let async_cx = cx.to_async();
    let assets = launch.assets;
    let runtime_log = launch.log.map(|draft| runtime_log::Writer::new(draft, cx));
    let on_error = runtime_log.as_ref().map(runtime_log::Writer::callback);
    view.update(cx, |view, _| {
        view.on_app_error(move |error| {
            if !active.get() {
                return;
            }
            if let Some(on_error) = &on_error {
                on_error(&error.to_string());
            }
            if error.is_fatal() {
                *slot.borrow_mut() = Some(error.to_string());
                // Redraw the Space once the engine's callback has returned.
                let space = space.clone();
                async_cx
                    .spawn(async move |cx| space.update(cx, |_, cx| cx.notify()).ok())
                    .detach();
            }
        });
        if let Some(assets) = assets {
            view.set_asset_base(Some(AssetBase::Directory(assets)));
        }
        view.load(NshApp::Js(bundle));
    });
    let running = Running {
        app_id: launch.identity.app_id,
        install: launch.identity.install,
        sha256: launch.sha256,
        declared: launch.identity.declared,
        view,
        granted,
        channel,
        failure,
        accepts_errors,
        runtime_log,
        watch: None,
    };
    apply_theme(&running, cx);
    Ok(running)
}

/// An embedded view of the package: its own storage folder, this host
/// channel, the default limits.
// qual:allow(dry, boilerplate) reason: "nsh's options own their strings; the copies are three short values per start."
fn options(launch: &Launch, paths: &Paths, channel: &HostChannel) -> AppOptions {
    let app_id = &launch.identity.app_id;
    let data_dir = if app_id.starts_with(crate::drafts::APP_ID_PREFIX) {
        paths.draft_runtime(app_id, &launch.identity.key_id, &launch.identity.install)
    } else {
        paths.data(app_id, &launch.identity.key_id)
    };
    AppOptions {
        inline_root: true,
        app_id: app_id.clone(),
        title: launch.title.clone(),
        data_dir: Some(data_dir),
        host: channel.clone(),
        ..AppOptions::default()
    }
}

/// The package's bundle with an explicit grant: the granted host names and
/// nothing else, so a package without a declaration gets no more.
fn granted_bundle(
    bundle: &nsh_engine::Bundle,
    granted: &[Tier],
) -> Result<nsh_engine::Bundle, String> {
    let names: Vec<&str> = granted.iter().map(|tier| tier.host_name()).collect();
    let capabilities = nsh_engine::parse_capabilities(&json!({ "host": names }).to_string())?;
    let mut bundle = bundle.clone();
    bundle.policy.granted = Some(capabilities);
    Ok(bundle)
}

impl Running {
    /// Sends new readings while the Space is visible; stops when it is not.
    pub(crate) fn set_visible(&mut self, visible: bool, cx: &mut App) {
        self.watch = visible.then(|| host::hub(cx).watch(&self.channel, &self.granted));
    }

    /// Stops the package's engine and its readings.
    pub(crate) fn stop(mut self, cx: &mut App) {
        self.accepts_errors.set(false);
        self.runtime_log = None;
        self.watch = None;
        self.view.update(cx, |view, _| view.stop());
    }
}

/// Hands the app's theme to the package: its tokens, the text edge, and
/// light or dark.
pub(crate) fn apply_theme(running: &Running, cx: &mut App) {
    let tokens = Tokens::current(cx);
    let dark = gpui_kit::component::Theme::global(cx).is_dark();
    let vars = crate::theme::css_vars(&tokens, workspace::text_edge(&tokens)).to_string();
    running.view.update(cx, |view, cx| {
        // A theme the package cannot read leaves its own in place.
        let _ = view.set_theme_json(&vars, cx);
        view.set_appearance(
            if dark {
                Appearance::Dark
            } else {
                Appearance::Light
            },
            cx,
        );
    });
}

/// Hands every theme change to the running package.
pub(crate) fn follow_theme(cx: &mut Context<TsxSpaces>) {
    cx.observe_global::<gpui_kit::component::Theme>(|this, cx| {
        if let Some(running) = &this.running {
            apply_theme(running, cx);
        }
    })
    .detach();
}

#[cfg(test)]
mod tests {
    use super::granted_bundle;
    use crate::fixtures::{package, signer};
    use crate::store::{Paths, install};
    use subspace_tsx_system::Tier;

    #[test]
    fn the_bundle_is_granted_exactly_the_granted_names() {
        let folder = tempfile::tempdir().unwrap();
        let paths = Paths::beside(&folder.path().join("config.json"));
        let signer = signer();
        let source = folder.path().join("app.nshpkg");
        std::fs::write(&source, package(&signer, "dev.example.app", 1, false)).unwrap();
        let verified = install(&paths, std::slice::from_ref(&signer.root), &source).unwrap();
        let none = granted_bundle(&verified.bundle, &[]).unwrap();
        assert!(none.policy.granted.unwrap().host.is_empty());
        let some = granted_bundle(&verified.bundle, &[Tier::Metrics, Tier::Facts]).unwrap();
        assert_eq!(
            some.policy.granted.unwrap().host,
            ["subspace.system.metrics", "subspace.system.facts"]
        );
    }
}
