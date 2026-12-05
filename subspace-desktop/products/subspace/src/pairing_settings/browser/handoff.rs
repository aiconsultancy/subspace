//! Serve a one-shot page that posts a browser invite to the configured web app.
use std::io::{self, Read as _, Write as _};
use std::net::{TcpListener, TcpStream};
use std::time::{Duration, Instant};

use subspace_framework::core::Secret;
use url::Url;
use uuid::Uuid;

const WAIT: Duration = Duration::from_secs(20);
const POLL: Duration = Duration::from_millis(50);
const REQUEST_TIMEOUT: Duration = Duration::from_secs(1);
const HEADER_LIMIT: usize = 8192;

pub(super) fn start(url: &Url, invite: Secret) -> io::Result<String> {
    let listener = TcpListener::bind(("127.0.0.1", 0))?;
    listener.set_nonblocking(true)?;
    let host = listener.local_addr()?.to_string();
    let path = format!("/{}", Uuid::new_v4().simple());
    let address = format!("http://{host}{path}");
    let target = url.origin().ascii_serialization();
    std::thread::Builder::new()
        .name("subspace-browser-pairing".into())
        .spawn(move || serve(&listener, &host, &path, &target, invite))?;
    Ok(address)
}

fn serve(listener: &TcpListener, host: &str, path: &str, target: &str, invite: Secret) {
    let deadline = Instant::now() + WAIT;
    while Instant::now() < deadline {
        match listener.accept() {
            Ok((mut stream, _)) => {
                if answer(&mut stream, host, path, target, &invite).unwrap_or(false) {
                    return;
                }
            }
            Err(error) if error.kind() == io::ErrorKind::WouldBlock => std::thread::sleep(POLL),
            Err(_) => return,
        }
    }
}

fn answer(
    stream: &mut TcpStream,
    host: &str,
    path: &str,
    target: &str,
    invite: &Secret,
) -> io::Result<bool> {
    stream.set_nonblocking(false)?;
    stream.set_read_timeout(Some(REQUEST_TIMEOUT))?;
    stream.set_write_timeout(Some(REQUEST_TIMEOUT))?;
    let head = read_head(stream)?;
    if !matches_handoff(&head, host, path) {
        stream.write_all(
            b"HTTP/1.1 404 Not Found\r\nContent-Length: 0\r\nConnection: close\r\n\r\n",
        )?;
        return Ok(false);
    }
    stream.write_all(response(target, invite).as_bytes())?;
    Ok(true)
}

fn read_head(stream: &mut TcpStream) -> io::Result<String> {
    let mut buffer = [0; HEADER_LIMIT];
    let deadline = Instant::now() + REQUEST_TIMEOUT;
    let mut filled = 0;
    while filled < HEADER_LIMIT && Instant::now() < deadline {
        let count = stream.read(&mut buffer[filled..])?;
        if count == 0 {
            break;
        }
        filled += count;
        if buffer[..filled].ends_with(b"\r\n\r\n") {
            return Ok(String::from_utf8_lossy(&buffer[..filled]).into_owned());
        }
    }
    Ok(String::new())
}

fn matches_handoff(head: &str, host: &str, path: &str) -> bool {
    let mut lines = head.split("\r\n");
    if lines.next() != Some(format!("GET {path} HTTP/1.1").as_str()) {
        return false;
    }
    let mut hosts = lines
        .filter_map(|line| line.split_once(':'))
        .filter(|(name, _)| name.eq_ignore_ascii_case("host"))
        .map(|(_, value)| value.trim());
    hosts.next() == Some(host) && hosts.next().is_none()
}

fn response(target: &str, invite: &Secret) -> String {
    let nonce = Uuid::new_v4().simple();
    let html = format!(
        r#"<!doctype html><html lang="en"><meta charset="utf-8"><title>Pair this browser</title>
<form action="{target}/pair" method="post">
<input type="hidden" name="invite" value="{}"><button>Continue to Subspace</button>
</form><script nonce="{nonce}">document.forms[0].submit()</script></html>"#,
        invite.expose()
    );
    format!(
        "HTTP/1.1 200 OK\r\nContent-Type: text/html; charset=utf-8\r\nContent-Length: {}\r\nCache-Control: no-store\r\nReferrer-Policy: origin\r\nX-Content-Type-Options: nosniff\r\nContent-Security-Policy: default-src 'none'; script-src 'nonce-{nonce}'; frame-ancestors 'none'; base-uri 'none'; form-action {target}\r\nConnection: close\r\n\r\n{html}",
        html.len()
    )
}

#[cfg(test)]
mod tests {
    use super::{matches_handoff, start};
    use std::{
        io::{Read as _, Write as _},
        net::TcpStream,
    };
    use subspace_framework::core::Secret;
    use url::Url;

    #[test]
    fn only_the_local_host_and_fresh_path_receive_the_form() {
        let host = "127.0.0.1:1024";
        assert!(matches_handoff(
            "GET /fresh HTTP/1.1\r\nHost: 127.0.0.1:1024\r\n\r\n",
            host,
            "/fresh"
        ));
        assert!(!matches_handoff(
            "GET /other HTTP/1.1\r\nHost: 127.0.0.1:1024\r\n\r\n",
            host,
            "/fresh"
        ));
        assert!(!matches_handoff(
            "GET /fresh HTTP/1.1\r\nHost: example.test\r\n\r\n",
            host,
            "/fresh"
        ));
    }

    #[test]
    fn browser_receives_a_form_post_with_no_invite_in_the_address() {
        let url = Url::parse("https://example.test/pair").unwrap();
        let invite = "spair1.fixture";
        let address = start(&url, Secret::new(invite)).unwrap();
        assert!(!address.contains(invite));
        let local = Url::parse(&address).unwrap();
        let host = format!("127.0.0.1:{}", local.port().unwrap());
        let mut connection = TcpStream::connect(&host).unwrap();
        write!(
            connection,
            "GET {} HTTP/1.1\r\nHost: {host}\r\n\r\n",
            local.path()
        )
        .unwrap();
        let mut response = String::new();
        connection.read_to_string(&mut response).unwrap();
        assert!(response.contains("action=\"https://example.test/pair\" method=\"post\""));
        assert!(response.contains(&format!("name=\"invite\" value=\"{invite}\"")));
        assert!(response.starts_with("HTTP/1.1 200 OK\r\n"));
    }
}
