//! A private WebKit data store whose HTTPS proxy authenticates to the app.

use std::ffi::{CString, c_char};
use std::ptr;
use std::str::FromStr;

use objc2::{MainThreadMarker, rc::Retained, runtime::NSObject};
use objc2_foundation::{NSArray, NSObjectNSKeyValueCoding, NSUUID, ns_string};
use objc2_web_kit::{WKWebViewConfiguration, WKWebsiteDataStore};
use wry::WebViewBuilderExtMacos as _;

const ERROR: &str = "Subspace could not configure the private web connection.";

#[link(name = "Network", kind = "framework")]
unsafe extern "C" {
    fn nw_endpoint_create_host(host: *const c_char, port: *const c_char) -> *mut NSObject;

    fn nw_proxy_config_create_http_connect(
        endpoint: *const NSObject,
        tls_options: *const NSObject,
    ) -> *mut NSObject;

    fn nw_proxy_config_set_username_and_password(
        config: *const NSObject,
        username: *const c_char,
        password: *const c_char,
    );

    fn nw_proxy_config_add_match_domain(config: *const NSObject, domain: *const c_char);

    fn nw_proxy_config_set_failover_allowed(config: *const NSObject, allowed: bool);
}

/// Apply the proxy before creating the view. Its data store is distinct from
/// other browser sessions. A configured private host requires this setup.
pub(super) fn configure<'a>(
    builder: wry::WebViewBuilder<'a>,
    url: &str,
    store_id: Option<[u8; 16]>,
) -> Result<wry::WebViewBuilder<'a>, &'static str> {
    let Ok(url) = url::Url::from_str(url) else {
        return Ok(builder);
    };
    let Some(proxy) = subspace_client_fleet::operator_proxy(&url) else {
        return Ok(builder);
    };
    configure_proxy(builder, proxy, url.host_str(), store_id)
}

/// Fleet Console selects a fleet origin after its local page has loaded.
pub(super) fn configure_fleet_console(
    builder: wry::WebViewBuilder<'_>,
    store_id: [u8; 16],
) -> Result<wry::WebViewBuilder<'_>, &'static str> {
    let Some(proxy) = subspace_client_fleet::configured_operator_proxy() else {
        return Ok(builder);
    };
    // The bundled page may receive its destination after it opens. Every
    // connection uses the proxy, which admits only named private routes.
    configure_proxy(builder, proxy, std::iter::empty(), Some(store_id))
}

// qual:allow(complexity, unsafe) reason: "Network.framework has no Rust wrapper for creating authenticated WebKit proxy settings."
fn configure_proxy<'a, 'h>(
    builder: wry::WebViewBuilder<'a>,
    proxy: &subspace_client_fleet::OperatorProxy,
    hosts: impl IntoIterator<Item = &'h str>,
    store_id: Option<[u8; 16]>,
) -> Result<wry::WebViewBuilder<'a>, &'static str> {
    let main = MainThreadMarker::new().ok_or(ERROR)?;
    let host = CString::new(proxy.address().ip().to_string()).map_err(|_| ERROR)?;
    let port = CString::new(proxy.address().port().to_string()).map_err(|_| ERROR)?;
    let password = CString::new(proxy.password().expose()).map_err(|_| ERROR)?;

    // The Network functions return owned OS objects. WebKit retains the
    // configuration through the isolated store. The app targets macOS 15+.
    unsafe {
        let endpoint = Retained::from_raw(nw_endpoint_create_host(host.as_ptr(), port.as_ptr()))
            .ok_or(ERROR)?;
        let config = Retained::from_raw(nw_proxy_config_create_http_connect(
            Retained::as_ptr(&endpoint),
            ptr::null(),
        ))
        .ok_or(ERROR)?;
        nw_proxy_config_set_username_and_password(
            Retained::as_ptr(&config),
            c"subspace".as_ptr(),
            password.as_ptr(),
        );
        for host in hosts {
            let domain = CString::new(host).map_err(|_| ERROR)?;
            nw_proxy_config_add_match_domain(Retained::as_ptr(&config), domain.as_ptr());
        }
        nw_proxy_config_set_failover_allowed(Retained::as_ptr(&config), false);
        let configs = NSArray::arrayWithObject(&*config);
        let store = match store_id {
            Some(id) => WKWebsiteDataStore::dataStoreForIdentifier(&NSUUID::from_bytes(id), main),
            None => WKWebsiteDataStore::nonPersistentDataStore(main),
        };
        store.setValue_forKey(Some(&configs), ns_string!("proxyConfigurations"));
        let web = WKWebViewConfiguration::new(main);
        web.setWebsiteDataStore(&store);
        Ok(builder.with_webview_configuration(web))
    }
}
