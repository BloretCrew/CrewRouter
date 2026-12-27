use std::collections::BTreeMap;
use std::time::Duration;
use tokio::io::{AsyncReadExt, AsyncWriteExt};
use tokio::net::TcpStream;

#[derive(Clone, Debug, PartialEq, Eq)]
pub struct HttpRequest {
    pub method: String,
    pub path: String,
    pub query: Option<String>,
    pub headers: BTreeMap<String, String>,
    pub body: Vec<u8>,
}

#[derive(Clone, Debug)]
pub struct HttpResponse {
    pub status: u16,
    pub headers: Vec<(String, String)>,
    pub body: Vec<u8>,
}

impl HttpResponse {
    pub fn new(status: u16, content_type: &str, body: impl Into<Vec<u8>>) -> Self {
        Self {
            status,
            headers: vec![("Content-Type".into(), content_type.into())],
            body: body.into(),
        }
    }

    pub fn json(status: u16, value: &serde_json::Value) -> Self {
        Self::new(
            status,
            "application/json; charset=utf-8",
            serde_json::to_vec(value).unwrap_or_else(|_| b"{}".to_vec()),
        )
    }

    pub fn status_text(status: u16) -> &'static str {
        match status {
            200 => "OK",
            204 => "No Content",
            400 => "Bad Request",
            403 => "Forbidden",
            404 => "Not Found",
            405 => "Method Not Allowed",
            408 => "Request Timeout",
            413 => "Payload Too Large",
            500 => "Internal Server Error",
            _ => "OK",
        }
    }

    pub fn to_bytes(&self) -> Vec<u8> {
        let mut head = format!(
            "HTTP/1.1 {} {}\r\n",
            self.status,
            Self::status_text(self.status)
        );
        for (k, v) in &self.headers {
            if !k.eq_ignore_ascii_case("content-length") && !k.eq_ignore_ascii_case("connection") {
                head.push_str(&format!("{k}: {v}\r\n"));
            }
        }
        head.push_str(&format!(
            "Content-Length: {}\r\nConnection: close\r\n\r\n",
            self.body.len()
        ));
        let mut out = head.into_bytes();
        out.extend_from_slice(&self.body);
        out
    }
}

pub fn parse_request_head(head: &[u8]) -> Result<(String, String, BTreeMap<String, String>), String> {
    let text = std::str::from_utf8(head).map_err(|_| "请求头编码无效".to_string())?;
    let mut lines = text.split("\r\n");
    let request_line = lines.next().ok_or_else(|| "缺少请求行".to_string())?;
    let mut parts = request_line.split_whitespace();
    let method = parts.next().unwrap_or("").to_string();
    let target = parts.next().unwrap_or("").to_string();
    let version = parts.next().unwrap_or("");
    if method.is_empty() || target.is_empty() || !version.starts_with("HTTP/1.") || parts.next().is_some() {
        return Err("HTTP 请求行无效".to_string());
    }
    let mut headers = BTreeMap::new();
    for line in lines {
        if line.is_empty() {
            continue;
        }
        if line.starts_with(' ') || line.starts_with('\t') {
            return Err("不允许折行请求头".to_string());
        }
        let (name, value) = line.split_once(':').ok_or_else(|| "HTTP 请求头无效".to_string())?;
        let name_l = name.trim().to_ascii_lowercase();
        if name_l.is_empty() || name_l.chars().any(|c| !c.is_ascii_graphic()) {
            return Err("HTTP 请求头名称无效".to_string());
        }
        let value_t = value.trim().to_string();
        if let Some(existing) = headers.get(&name_l) {
            headers.insert(name_l, format!("{existing}, {value_t}"));
        } else {
            headers.insert(name_l, value_t);
        }
    }
    Ok((method, target, headers))
}

pub fn validate_body_length(headers: &BTreeMap<String, String>, max_body: usize) -> Result<usize, String> {
    if headers
        .get("transfer-encoding")
        .map(|v| !v.eq_ignore_ascii_case("identity"))
        .unwrap_or(false)
    {
        return Err("不支持 Transfer-Encoding".to_string());
    }
    let len = match headers.get("content-length") {
        None => 0,
        Some(raw) => raw.parse::<usize>().map_err(|_| "Content-Length 无效".to_string())?,
    };
    if len > max_body {
        return Err(format!("请求体超过 {max_body} 字节限制"));
    }
    Ok(len)
}

pub async fn read_http_request(stream: &mut TcpStream, max_body: usize) -> Result<HttpRequest, String> {
    let fut = async {
        let mut buf = Vec::with_capacity(2048);
        let mut chunk = [0u8; 1024];
        let header_end = loop {
            if let Some(pos) = find_subslice(&buf, b"\r\n\r\n") {
                break pos;
            }
            if buf.len() > 16 * 1024 {
                return Err("HTTP 请求头过大".to_string());
            }
            let n = stream.read(&mut chunk).await.map_err(|e| e.to_string())?;
            if n == 0 {
                return Err("连接在请求头完成前关闭".to_string());
            }
            buf.extend_from_slice(&chunk[..n]);
        };
        let (method, raw_target, headers) = parse_request_head(&buf[..header_end])?;
        let content_len = validate_body_length(&headers, max_body)?;
        let body_start = header_end + 4;
        while buf.len() < body_start + content_len {
            let n = stream.read(&mut chunk).await.map_err(|e| e.to_string())?;
            if n == 0 {
                return Err("连接在请求体完成前关闭".to_string());
            }
            buf.extend_from_slice(&chunk[..n]);
        }
        let body = buf[body_start..body_start + content_len].to_vec();
        let (path, query) = match raw_target.split_once('?') {
            Some((p, q)) => (p.to_string(), Some(q.to_string())),
            None => (raw_target.clone(), None),
        };
        Ok(HttpRequest {
            method,
            path,
            query,
            headers,
            body,
        })
    };
    tokio::time::timeout(Duration::from_secs(5), fut)
        .await
        .map_err(|_| "读取请求超时".to_string())?
}

pub async fn write_http_response(stream: &mut TcpStream, response: &HttpResponse) -> Result<(), String> {
    stream
        .write_all(&response.to_bytes())
        .await
        .map_err(|e| e.to_string())?;
    stream.shutdown().await.map_err(|e| e.to_string())
}

fn find_subslice(haystack: &[u8], needle: &[u8]) -> Option<usize> {
    if needle.is_empty() || haystack.len() < needle.len() {
        return None;
    }
    haystack.windows(needle.len()).position(|w| w == needle)
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn rejects_oversized_and_chunked_bodies() {
        let mut h = BTreeMap::new();
        h.insert("content-length".into(), "65537".into());
        assert!(validate_body_length(&h, 65_536).is_err());
        h.insert("content-length".into(), "65536".into());
        assert_eq!(validate_body_length(&h, 65_536).unwrap(), 65_536);
        let mut t = BTreeMap::new();
        t.insert("transfer-encoding".into(), "chunked".into());
        assert!(validate_body_length(&t, 65_536).is_err());
    }
}
