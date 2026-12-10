//! In-process fixtures for the client proxy tests: a SOCKS5 proxy that needs
//! RFC 1929 credentials and records each request, and a TLS destination whose
//! certificate a test CA issued for one host name. Nothing leaves the machine.
mod socks;
mod tls;

pub use socks::{ATYP_DOMAIN, ATYP_IPV4, ATYP_IPV6, Answer, Requests, socks5_proxy};
pub use tls::{
    TlsDestination, tls_destination, tls_destination_ipv6, tls_destination_stalling,
    tls_destination_stalling_with_root, tls_destination_with_foreign_leaf,
    tls_destination_with_root,
};
