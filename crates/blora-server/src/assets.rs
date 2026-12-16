// SPDX-License-Identifier: GPL-3.0-or-later
// Copyright (C) 2026 Blora Agent contributors

//! Embedded web assets and their HTTP responses.

use std::path::{Component, Path};

use axum::extract::Path as AxumPath;
use axum::http::{HeaderMap, HeaderValue, StatusCode, header};
use axum::response::{IntoResponse, Response};

const INDEX_HTML: &str = include_str!("../../../web/index.html");
const APP_JS: &str = include_str!("../../../web/app.js");
const ONBOARDING_JS: &str = include_str!("../../../web/onboarding.js");
const IMAGINE_JS: &str = include_str!("../../../web/imagine.js");
const APP_CSS: &str = include_str!("../../../web/app.css");
const LIQUID_CSS: &str = include_str!("../../../web/liquid.css");
const LIQUID_JS: &str = include_str!("../../../web/liquid.js");
const MOBILE_CSS: &str = include_str!("../../../web/mobile.css");
const MOBILE_JS: &str = include_str!("../../../web/mobile.js");
const RIGHT_PANEL_JS: &str = include_str!("../../../web/right-panel.js");
pub(super) const THINKING_ORBS_ENGINE: &str =
    include_str!("../../../web/vendor/thinking-orbs.engine.js");
pub(super) const THINKING_ORBS_HOST: &str = include_str!("../../../web/thinking-orbs-host.js");

pub(super) async fn index(headers: HeaderMap) -> Response {
    static_response(&headers, "text/html; charset=utf-8", INDEX_HTML)
}

pub(super) async fn web_access_js(headers: HeaderMap) -> Response {
    js_with_headers(&headers, include_str!("../../../web/web-access.js"))
}

pub(super) async fn app_js(headers: HeaderMap) -> Response {
    js_with_headers(&headers, APP_JS)
}

pub(super) async fn onboarding_js(headers: HeaderMap) -> Response {
    js_with_headers(&headers, ONBOARDING_JS)
}

pub(super) async fn imagine_js(headers: HeaderMap) -> Response {
    js_with_headers(&headers, IMAGINE_JS)
}

pub(super) async fn app_css(headers: HeaderMap) -> Response {
    css_with_headers(&headers, APP_CSS)
}

pub(super) async fn liquid_css(headers: HeaderMap) -> Response {
    css_with_headers(&headers, LIQUID_CSS)
}

pub(super) async fn liquid_js(headers: HeaderMap) -> Response {
    js_with_headers(&headers, LIQUID_JS)
}

pub(super) async fn mobile_css(headers: HeaderMap) -> Response {
    css_with_headers(&headers, MOBILE_CSS)
}

pub(super) async fn mobile_js(headers: HeaderMap) -> Response {
    js_with_headers(&headers, MOBILE_JS)
}

pub(super) async fn right_panel_js(headers: HeaderMap) -> Response {
    js_with_headers(&headers, RIGHT_PANEL_JS)
}

pub(super) async fn thinking_orbs_engine(headers: HeaderMap) -> Response {
    js_with_headers(&headers, THINKING_ORBS_ENGINE)
}

pub(super) async fn thinking_orbs_host(headers: HeaderMap) -> Response {
    js_with_headers(&headers, THINKING_ORBS_HOST)
}

pub(super) async fn vendor_asset(headers: HeaderMap, AxumPath(path): AxumPath<String>) -> Response {
    let Some(body) = resolve_vendor(&path) else {
        return StatusCode::NOT_FOUND.into_response();
    };
    if path.ends_with(".css") {
        css_with_headers(&headers, body)
    } else {
        js_with_headers(&headers, body)
    }
}

const BRAND_AVATAR_JPEG: &[u8] = include_bytes!("../../../web/brand/avatar.jpg");

pub(super) async fn favicon(headers: HeaderMap) -> Response {
    bytes_response(&headers, "image/jpeg", BRAND_AVATAR_JPEG)
}

mod vendor_assets {
    include!(concat!(env!("OUT_DIR"), "/vendor_assets.rs"));
}

pub(super) fn resolve_vendor(request: &str) -> Option<&'static str> {
    let request = request.trim_start_matches('/');
    if request.is_empty() {
        return None;
    }
    let path = Path::new(request);
    if path.components().any(|component| {
        matches!(
            component,
            Component::ParentDir | Component::Prefix(_) | Component::RootDir
        )
    }) {
        return None;
    }
    let ext = path.extension()?.to_str()?;
    if !matches!(ext, "css" | "js") {
        return None;
    }
    vendor_assets::VENDOR_ASSETS
        .iter()
        .find_map(|(path, contents)| (*path == request).then_some(*contents))
}

fn asset_etag(body: impl AsRef<[u8]>) -> String {
    let mut hash: u64 = 0xcbf2_9ce4_8422_2325;
    for &byte in body.as_ref() {
        hash ^= u64::from(byte);
        hash = hash.wrapping_mul(0x0000_0100_0000_01b3);
    }
    format!("\"{:x}-{:x}\"", body.as_ref().len(), hash)
}

fn cached_etag(body: &'static str) -> HeaderValue {
    use std::collections::HashMap;
    use std::sync::{OnceLock, RwLock};

    static CACHE: OnceLock<RwLock<HashMap<usize, HeaderValue>>> = OnceLock::new();
    let cache = CACHE.get_or_init(|| RwLock::new(HashMap::new()));
    let key = body.as_ptr() as usize;
    if let Ok(guard) = cache.read()
        && let Some(value) = guard.get(&key)
    {
        return value.clone();
    }
    let etag = asset_etag(body);
    let value = HeaderValue::from_str(&etag).expect("valid hex etag");
    if let Ok(mut guard) = cache.write() {
        guard.insert(key, value.clone());
    }
    value
}

fn static_response(
    request_headers: &HeaderMap,
    content_type: &'static str,
    body: &'static str,
) -> Response {
    let etag_header = cached_etag(body);
    let etag = etag_header.to_str().unwrap_or("");
    let mut headers = HeaderMap::new();
    headers.insert(
        header::CACHE_CONTROL,
        HeaderValue::from_static("no-cache, must-revalidate"),
    );
    headers.insert(header::ETAG, etag_header.clone());
    if request_headers
        .get(header::IF_NONE_MATCH)
        .and_then(|value| value.to_str().ok())
        .is_some_and(|raw| {
            raw.split(',')
                .any(|tag| tag.trim() == etag || tag.trim() == "*")
        })
    {
        return (StatusCode::NOT_MODIFIED, headers).into_response();
    }
    headers.insert(header::CONTENT_TYPE, HeaderValue::from_static(content_type));
    (headers, body).into_response()
}

fn bytes_response(
    request_headers: &HeaderMap,
    content_type: &'static str,
    body: &'static [u8],
) -> Response {
    let etag = asset_etag(body);
    let mut headers = HeaderMap::new();
    headers.insert(
        header::CACHE_CONTROL,
        HeaderValue::from_static("no-cache, must-revalidate"),
    );
    headers.insert(
        header::ETAG,
        HeaderValue::from_str(&etag).expect("valid hex etag"),
    );
    if request_headers
        .get(header::IF_NONE_MATCH)
        .and_then(|value| value.to_str().ok())
        .is_some_and(|raw| {
            raw.split(',')
                .any(|tag| tag.trim() == etag || tag.trim() == "*")
        })
    {
        return (StatusCode::NOT_MODIFIED, headers).into_response();
    }
    headers.insert(header::CONTENT_TYPE, HeaderValue::from_static(content_type));
    (headers, body).into_response()
}

pub(super) fn css_with_headers(request_headers: &HeaderMap, body: &'static str) -> Response {
    static_response(request_headers, "text/css; charset=utf-8", body)
}

pub(super) fn js_with_headers(request_headers: &HeaderMap, body: &'static str) -> Response {
    static_response(request_headers, "text/javascript; charset=utf-8", body)
}

pub(crate) fn js(body: &'static str) -> Response {
    let mut headers = HeaderMap::new();
    headers.insert(
        header::CONTENT_TYPE,
        HeaderValue::from_static("text/javascript; charset=utf-8"),
    );
    (headers, body).into_response()
}

#[cfg(test)]
mod tests {
    use super::{asset_etag, js_with_headers, resolve_vendor};
    use axum::http::{HeaderMap, HeaderValue, StatusCode, header};

    #[test]
    fn vendor_paths_are_confined_and_supported() {
        assert!(resolve_vendor("../secret.css").is_none());
        assert!(resolve_vendor("components/alert/alert.rs").is_none());
        assert!(resolve_vendor("tokens.css").is_some());
        assert!(resolve_vendor("foundations/reset.css").is_some());
    }

    #[test]
    fn static_assets_support_etag_and_304_not_modified() {
        let body = "console.log('ok');";
        let etag = asset_etag(body);
        let first = js_with_headers(&HeaderMap::new(), body);
        assert_eq!(first.status(), StatusCode::OK);
        assert_eq!(
            first
                .headers()
                .get(header::ETAG)
                .and_then(|v| v.to_str().ok()),
            Some(etag.as_str())
        );

        let mut req_headers = HeaderMap::new();
        req_headers.insert(header::IF_NONE_MATCH, HeaderValue::from_str(&etag).unwrap());
        let cached = js_with_headers(&req_headers, body);
        assert_eq!(cached.status(), StatusCode::NOT_MODIFIED);
    }
}
