//! Sends the "Send Feedback" form to barrven.com. The renderer builds the
//! multipart body; this module only checks it, adds the app key and posts it.
//!
//! The key (`BASIC_PDF_FEEDBACK_KEY`, set when building the installer) is
//! compiled into the shell, so it is never in the renderer's JavaScript or in
//! this repository. It can still be pulled out of the installed program by
//! someone determined, so it identifies the app and can be revoked on the
//! server; it is not a secret.

use std::io::Read;
use std::time::Duration;

use ureq::tls::{TlsConfig, TlsProvider};

const DEFAULT_URL: &str = "https://barrven.com/api/feedback";

/// Largest body the shell will forward (the server accepts less than this).
pub const MAX_BODY: usize = 20 * 1024 * 1024;

/// The app key, or `None` in a build made without `BASIC_PDF_FEEDBACK_KEY`.
pub fn configured_key() -> Option<&'static str> {
    option_env!("BASIC_PDF_FEEDBACK_KEY").filter(|k| !k.is_empty())
}

/// The endpoint; `BASIC_PDF_FEEDBACK_URL` at build time points a dev build elsewhere.
pub fn endpoint() -> &'static str {
    option_env!("BASIC_PDF_FEEDBACK_URL").unwrap_or(DEFAULT_URL)
}

/// Only a browser-style multipart form is forwarded, and not an oversized one.
pub fn check_request(content_type: &str, len: usize) -> Result<(), String> {
    let boundary = content_type.strip_prefix("multipart/form-data; boundary=");
    let boundary_ok = boundary.is_some_and(|b| {
        !b.is_empty()
            && b.len() <= 200
            && b.chars().all(|c| c.is_ascii_alphanumeric() || "-_'()+,./:=?".contains(c))
    });
    if !boundary_ok {
        return Err("The feedback form was not built correctly.".into());
    }
    if len == 0 || len > MAX_BODY {
        return Err("Your feedback or its attachments are too large.".into());
    }
    Ok(())
}

/// What to tell the user for a reply from the server (`None` means it was accepted).
pub fn failure_message(status: u16, body: &str) -> Option<String> {
    match status {
        200 | 201 => None,
        401 | 403 => Some("This version of Basic PDF can't send feedback right now.".into()),
        413 => Some("Your feedback or its attachments are too large.".into()),
        429 => Some("You've sent a lot of feedback recently. Please try again later.".into()),
        422 => {
            let detail = serde_json::from_str::<serde_json::Value>(body)
                .ok()
                .and_then(|v| v.get("error").and_then(|e| e.as_str().map(str::to_owned)))
                .map(|s| s.chars().filter(|c| !c.is_control()).take(200).collect::<String>())
                .filter(|s| !s.is_empty());
            Some(detail.unwrap_or_else(|| "The feedback could not be accepted.".into()))
        }
        n => Some(format!("The feedback server had a problem (status {n}). Please try again later.")),
    }
}

/// Posts one multipart body. Blocking: call from an async Tauri command.
pub fn submit(url: &str, key: &str, content_type: &str, body: &[u8]) -> Result<(), String> {
    check_request(content_type, body.len())?;

    let agent: ureq::Agent = ureq::Agent::config_builder()
        // The system's TLS (SChannel on Windows) and certificate store.
        .tls_config(TlsConfig::builder().provider(TlsProvider::NativeTls).build())
        .http_status_as_error(false)
        .timeout_global(Some(Duration::from_secs(30)))
        .build()
        .into();

    let mut response = agent
        .post(url)
        .header("X-Feedback-Key", key)
        .header("Content-Type", content_type)
        .send(body)
        .map_err(|_| "Couldn't reach the feedback server. Check your internet connection.".to_string())?;

    let status = response.status().as_u16();
    let mut text = String::new();
    let _ = response.body_mut().as_reader().take(4096).read_to_string(&mut text);

    match failure_message(status, &text) {
        None => Ok(()),
        Some(message) => Err(message),
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::io::{Read, Write};
    use std::net::TcpListener;

    const CT: &str = "multipart/form-data; boundary=----WebKitFormBoundaryAbc123";

    #[test]
    fn accepts_a_browser_multipart_form() {
        assert!(check_request(CT, 1000).is_ok());
    }

    #[test]
    fn refuses_other_content_types_and_odd_boundaries() {
        assert!(check_request("application/json", 10).is_err());
        assert!(check_request("multipart/form-data", 10).is_err());
        assert!(check_request("multipart/form-data; boundary=", 10).is_err());
        assert!(check_request("multipart/form-data; boundary=a\r\nX-Evil: 1", 10).is_err());
        assert!(check_request(&format!("multipart/form-data; boundary={}", "a".repeat(300)), 10).is_err());
    }

    #[test]
    fn refuses_empty_and_oversized_bodies() {
        assert!(check_request(CT, 0).is_err());
        assert!(check_request(CT, MAX_BODY + 1).is_err());
        assert!(check_request(CT, MAX_BODY).is_ok());
    }

    #[test]
    fn maps_server_replies_to_messages() {
        assert_eq!(failure_message(201, ""), None);
        assert!(failure_message(401, "").unwrap().contains("can't send feedback"));
        assert!(failure_message(403, "").unwrap().contains("can't send feedback"));
        assert!(failure_message(413, "").unwrap().contains("too large"));
        assert!(failure_message(429, "").unwrap().contains("try again later"));
        assert!(failure_message(500, "").unwrap().contains("status 500"));
    }

    #[test]
    fn shows_the_servers_reason_for_a_422_but_cleans_it() {
        let m = failure_message(422, r#"{"error":"\"message\" is required.\u0007"}"#).unwrap();
        assert_eq!(m, "\"message\" is required.");
        assert_eq!(failure_message(422, "not json").unwrap(), "The feedback could not be accepted.");
        let long = format!(r#"{{"error":"{}"}}"#, "x".repeat(500));
        assert_eq!(failure_message(422, &long).unwrap().chars().count(), 200);
    }

    /// A one-shot local server that records the request and answers with `status`.
    fn serve_once(status: &'static str, reply: &'static str) -> (String, std::thread::JoinHandle<String>) {
        let listener = TcpListener::bind("127.0.0.1:0").unwrap();
        let url = format!("http://{}/api/feedback", listener.local_addr().unwrap());
        let handle = std::thread::spawn(move || {
            let (mut stream, _) = listener.accept().unwrap();
            let mut seen = Vec::new();
            let mut buf = [0u8; 4096];
            loop {
                let n = stream.read(&mut buf).unwrap();
                seen.extend_from_slice(&buf[..n]);
                let text = String::from_utf8_lossy(&seen).to_string();
                if let Some(head_end) = text.find("\r\n\r\n") {
                    let len = text
                        .lines()
                        .find_map(|l| l.to_ascii_lowercase().strip_prefix("content-length: ").map(|v| v.trim().parse::<usize>().unwrap()))
                        .unwrap_or(0);
                    if seen.len() >= head_end + 4 + len {
                        break;
                    }
                }
                if n == 0 {
                    break;
                }
            }
            let response = format!("HTTP/1.1 {status}\r\nContent-Type: application/json\r\nContent-Length: {}\r\nConnection: close\r\n\r\n{reply}", reply.len());
            stream.write_all(response.as_bytes()).unwrap();
            String::from_utf8_lossy(&seen).to_string()
        });
        (url, handle)
    }

    #[test]
    fn posts_the_body_with_the_key_header() {
        let (url, server) = serve_once("201 Created", r#"{"ok":true,"id":1}"#);
        submit(&url, "bvfk_testkey", CT, b"--body--").unwrap();
        let request = server.join().unwrap().to_ascii_lowercase();
        assert!(request.starts_with("post /api/feedback"));
        assert!(request.contains("x-feedback-key: bvfk_testkey"));
        assert!(request.contains("content-type: multipart/form-data; boundary=----webkitformboundaryabc123"));
        assert!(request.ends_with("--body--"));
    }

    #[test]
    fn reports_a_refusal_from_the_server() {
        let (url, server) = serve_once("401 Unauthorized", r#"{"error":"A valid X-Feedback-Key header is required."}"#);
        let error = submit(&url, "bvfk_wrong", CT, b"x").unwrap_err();
        server.join().unwrap();
        assert!(error.contains("can't send feedback"));
    }

    #[test]
    fn reports_an_unreachable_server() {
        let error = submit("http://127.0.0.1:1/api/feedback", "k", CT, b"x").unwrap_err();
        assert!(error.contains("Couldn't reach"));
    }
}
