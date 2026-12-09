//! How the IRC and API clients reach their servers. The host chooses a
//! [`Route`] for each new connection or client: directly with Desktop's
//! existing transport, directly with verified trust, or through a loopback
//! SOCKS5 proxy such as the one an embedded Tailscale node offers.
//! Nothing here is global, so the host can change the route at any time and
//! the next connection uses the new one.
mod ca;
mod socks5;
pub mod tls;

pub use ca::{InvalidCa, PrivateCa};
pub use socks5::{InvalidProxy, Socks5, Socks5Error};

/// The route for one connection or client.
#[derive(Debug, Clone, Default, PartialEq, Eq)]
pub enum Route {
    /// The client's usual transport: system networking, or a desktop
    /// product's own CONNECT helper where it configured one.
    #[default]
    Direct,
    /// Direct connection using the shared offline verifier and an optional
    /// pinned root. Unlike Desktop's Direct, no CONNECT helper is used.
    DirectVerified { ca: Option<PrivateCa> },
    /// Through an authenticated SOCKS5 proxy on this computer, which resolves
    /// the server's name. TLS is required, and verifies the original host name
    /// against system trust, or against `ca` alone when there is one.
    Socks5 {
        proxy: Socks5,
        ca: Option<PrivateCa>,
    },
}
