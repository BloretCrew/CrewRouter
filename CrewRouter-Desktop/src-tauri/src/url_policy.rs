use std::future::Future;
use std::net::{IpAddr, Ipv4Addr, Ipv6Addr};
use std::pin::Pin;
use std::sync::Arc;
use url::{Host, Url};

pub type LookupFuture = Pin<Box<dyn Future<Output = Result<Vec<IpAddr>, String>> + Send>>;
pub type LookupFn = Arc<dyn Fn(String) -> LookupFuture + Send + Sync>;

#[derive(Clone)]
pub struct ValidateOptions {
    pub allow_localhost: bool,
    pub resolve_dns: bool,
    pub require_port: bool,
    pub lookup: Option<LookupFn>,
}

impl Default for ValidateOptions {
    fn default() -> Self {
        Self {
            allow_localhost: false,
            resolve_dns: true,
            require_port: false,
            lookup: None,
        }
    }
}

impl ValidateOptions {
    pub fn local() -> Self {
        Self {
            allow_localhost: true,
            ..Self::default()
        }
    }

    pub fn offline(allow_localhost: bool) -> Self {
        Self {
            allow_localhost,
            resolve_dns: false,
            ..Self::default()
        }
    }
}

// 与 src/url-policy.js 中 15 组 IPv4 区间一一对应（用 u32 避免点分字面量转义歧义）。
const IPV4_PRIVATE: [(u32, u32); 15] = [
    (0u32, 16_777_215u32),
    (167_772_160u32, 184_549_375u32),
    (1_681_915_904u32, 1_686_110_207u32),
    (2_130_706_432u32, 2_147_483_647u32),
    (2_851_995_648u32, 2_852_061_183u32),
    (2_886_729_728u32, 2_887_778_303u32),
    (3_221_225_472u32, 3_221_225_727u32),
    (3_221_225_984u32, 3_221_226_239u32),
    (3_227_017_984u32, 3_227_018_239u32),
    (3_232_235_520u32, 3_232_301_055u32),
    (3_323_068_416u32, 3_323_199_487u32),
    (3_325_256_704u32, 3_325_256_959u32),
    (3_405_803_776u32, 3_405_804_031u32),
    (3_758_096_384u32, 4_026_531_839u32),
    (4_026_531_840u32, 4_294_967_295u32),
];

const SENSITIVE_QUERY_WORDS: [&str; 8] = [
    "token", "secret", "key", "code", "auth", "ticket", "session", "state",
];

pub fn is_sensitive_query_key(key: &str) -> bool {
    let lower = key.to_ascii_lowercase();
    SENSITIVE_QUERY_WORDS.iter().any(|w| lower.contains(w))
}

fn parse_strict_ipv4(s: &str) -> Option<u32> {
    let parts: Vec<&str> = s.split('.').collect();
    if parts.len() != 4 {
        return None;
    }
    let mut n: u32 = 0;
    for p in parts {
        if p.is_empty() || !p.bytes().all(|b| b.is_ascii_digit()) || (p.len() > 1 && p.starts_with('0')) {
            return None;
        }
        let v: u32 = p.parse().ok()?;
        if v > 255 {
            return None;
        }
        n = (n << 8) | v;
    }
    Some(n)
}

pub fn is_private_ipv4(ip: &str) -> bool {
    if let Some(n) = parse_strict_ipv4(ip) {
        return IPV4_PRIVATE.iter().any(|(a, b)| n >= *a && n <= *b);
    }
    false
}

fn ipv6_embedded_v4(groups: &[u16; 8], hi: usize, lo: usize) -> Ipv4Addr {
    Ipv4Addr::new(
        (groups[hi] >> 8) as u8,
        (groups[hi] & 0xff) as u8,
        (groups[lo] >> 8) as u8,
        (groups[lo] & 0xff) as u8,
    )
}

pub fn is_private_ipv6(ip: &str) -> bool {
    let normalized = ip
        .trim_start_matches('[')
        .trim_end_matches(']')
        .split('%')
        .next()
        .unwrap_or("")
        .to_ascii_lowercase();
    if normalized.contains('.') {
        if let Some(v4) = normalized.rsplit(':').next() {
            if is_strict_ipv4_str(v4) {
                return is_private_ipv4(v4);
            }
        }
    }
    let Ok(parsed): Result<Ipv6Addr, _> = normalized.parse() else {
        // 与 JS net.isIPv6 一致：非 IPv6 字符串（如普通域名）返回 false。
        return false;
    };
    let groups = parsed.segments();
    if groups.iter().all(|&g| g == 0) || (groups[..7].iter().all(|&g| g == 0) && groups[7] == 1) {
        return true;
    }
    if (groups[0] & 0xfe00) == 0xfc00
        || (groups[0] & 0xffc0) == 0xfe80
        || (groups[0] & 0xffc0) == 0xfec0
        || (groups[0] & 0xff00) == 0xff00
    {
        return true;
    }
    if groups[..6].iter().all(|&g| g == 0) {
        return true; // deprecated IPv4-compatible ::/96
    }
    if groups[..5].iter().all(|&g| g == 0) && groups[5] == 0xffff {
        return is_private_ipv4(&ipv6_embedded_v4(&groups, 6, 7).to_string());
    }
    if groups[0] == 0x0064 && groups[1] == 0xff9b && groups[2..6].iter().all(|&g| g == 0) {
        return is_private_ipv4(&ipv6_embedded_v4(&groups, 6, 7).to_string());
    }
    if groups[0] == 0x0064 && groups[1] == 0xff9b && groups[2] == 1 {
        return true;
    }
    if groups[0] == 0x2002 {
        return is_private_ipv4(&ipv6_embedded_v4(&groups, 1, 2).to_string());
    }
    groups[0] == 0x2001 && (groups[1] == 0 || groups[1] == 0x0db8)
}

fn is_strict_ipv4_str(s: &str) -> bool {
    parse_strict_ipv4(s).is_some()
}

pub fn is_local_host(host: &str) -> bool {
    matches!(
        host.to_ascii_lowercase().as_str(),
        "localhost" | "localhost.localdomain" | "local" | "broadcasthost"
    )
}

pub fn is_loopback_host(host: &str) -> bool {
    let h = host.trim_start_matches('[').trim_end_matches(']').to_ascii_lowercase();
    is_local_host(&h)
        || h == "::1"
        || (parse_strict_ipv4(&h).is_some() && h.starts_with("127."))
}

pub fn is_private_host(host: &str) -> bool {
    let h = host.trim_start_matches('[').trim_end_matches(']');
    is_private_ipv4(h) || is_private_ipv6(h) || is_local_host(h)
}

pub fn is_blocked_host(host: &str) -> bool {
    let h = host.trim_start_matches('[').trim_end_matches(']');
    if is_private_host(h)
        || h.starts_with("192.0.2.")
        || h.starts_with("198.51.100.")
        || h.starts_with("203.0.113.")
    {
        return true;
    }
    if let Some(n) = parse_strict_ipv4(h) {
        let first = (n >> 24) as u8;
        return !(1..=223).contains(&first);
    }
    false
}

pub fn redact_url(input: &str) -> String {
    let Ok(mut url) = Url::parse(input) else {
        return "[invalid-url]".to_string();
    };
    let raw_pairs: Vec<(String, String)> = url
        .query_pairs()
        .map(|(k, v)| (k.into_owned(), v.into_owned()))
        .collect();
    if !raw_pairs.is_empty() {
        // 复刻 URLSearchParams.set：同名敏感 key 合并到首次出现位置并删除后续重复项。
        let mut out: Vec<(String, String)> = Vec::new();
        for (k, v) in raw_pairs {
            if is_sensitive_query_key(&k) {
                if let Some(slot) = out.iter_mut().find(|(ek, _)| ek == &k) {
                    slot.1 = "[REDACTED]".to_string();
                } else {
                    out.push((k, "[REDACTED]".to_string()));
                }
            } else {
                out.push((k, v));
            }
        }
        url.query_pairs_mut().clear().extend_pairs(out);
    }
    if !url.username().is_empty() || url.password().is_some() {
        let _ = url.set_username("[REDACTED]");
        let _ = url.set_password(None);
    }
    if url.fragment().is_some() {
        url.set_fragment(Some("[REDACTED]"));
    }
    url.to_string()
}

pub fn origin_of(url: &Url) -> String {
    url.origin().ascii_serialization()
}

async fn resolve_addresses(host: &str, port: u16, custom: Option<&LookupFn>) -> Result<Vec<IpAddr>, String> {
    if let Some(lookup) = custom {
        return lookup(host.to_string()).await;
    }
    let addrs = tokio::net::lookup_host((host, port))
        .await
        .map_err(|e| e.to_string())?;
    Ok(addrs.map(|s| s.ip()).collect())
}

pub async fn validate_remote_url(input: &str, options: &ValidateOptions) -> Result<Url, String> {
    if input.trim().is_empty() {
        return Err("URL 不能为空".to_string());
    }
    let url = Url::parse(input).map_err(|_| "URL 格式无效".to_string())?;
    if !matches!(url.scheme(), "http" | "https") {
        return Err("仅允许 http/https".to_string());
    }
    let has_sensitive_query = url
        .query_pairs()
        .any(|(k, _)| is_sensitive_query_key(k.as_ref()));
    if !url.username().is_empty()
        || url.password().is_some()
        || url.fragment().is_some()
        || has_sensitive_query
    {
        return Err("URL 不得包含凭据、fragment 或敏感参数".to_string());
    }
    if options.require_port && url.port().is_none() {
        return Err("必须指定端口".to_string());
    }

    let host = match url.host() {
        Some(Host::Ipv4(a)) => a.to_string(),
        Some(Host::Ipv6(a)) => a.to_string(),
        Some(Host::Domain(d)) => d.trim_start_matches('[').trim_end_matches(']').to_ascii_lowercase(),
        None => return Err("URL 格式无效".to_string()),
    };

    // 仅在显式 Local 流程中放行 loopback 目标；其他私网地址即便 allow_localhost 也不放行。
    let explicitly_local_target = options.allow_localhost && is_loopback_host(&host);
    if is_blocked_host(&host) && !explicitly_local_target {
        return Err("不允许连接本地或保留地址".to_string());
    }

    let is_ip = host.parse::<IpAddr>().is_ok();
    if options.resolve_dns && !is_ip && !is_local_host(&host) {
        let port = url.port_or_known_default().unwrap_or(80);
        let addresses = resolve_addresses(&host, port, options.lookup.as_ref())
            .await
            .map_err(|_| "域名 DNS 解析失败".to_string())?;
        if addresses.is_empty()
            || addresses.iter().any(|addr| {
                let resolved = addr.to_string().to_ascii_lowercase();
                is_blocked_host(&resolved)
                    && !(explicitly_local_target && is_loopback_host(&resolved))
            })
        {
            return Err("域名解析到本地或内网地址".to_string());
        }
    }

    Ok(url)
}

pub fn is_valid_http_url_str(s: &str) -> bool {
    Url::parse(s).ok().map(|u| matches!(u.scheme(), "http" | "https")).unwrap_or(false)
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::net::Ipv4Addr;

    fn ip4(a: u8, b: u8, c: u8, d: u8) -> String {
        Ipv4Addr::new(a, b, c, d).to_string()
    }

    fn fixed_lookup(ips: Vec<String>) -> LookupFn {
        Arc::new(move |_host: String| {
            let list = ips.clone();
            Box::pin(async move {
                Ok(list
                    .iter()
                    .map(|s| s.parse::<IpAddr>().unwrap())
                    .collect::<Vec<_>>())
            })
        })
    }

    #[test]
    fn ipv4_and_ipv6_private_classification_matches_js() {
        for (a, b, c, d) in [
            (0, 0, 0, 0), (10, 0, 0, 8), (100, 64, 0, 1), (127, 0, 0, 1),
            (169, 254, 1, 1), (172, 16, 0, 1), (172, 31, 255, 255),
            (192, 0, 0, 1), (192, 0, 2, 1), (192, 88, 99, 1), (192, 168, 1, 1),
            (198, 18, 0, 1), (198, 51, 100, 1), (203, 0, 113, 1), (224, 0, 0, 1),
            (255, 255, 255, 255), (1, 0, 0, 0), (240, 0, 0, 1),
        ] {
            if (a, b, c, d) == (1, 0, 0, 0) {
                assert!(!is_private_ipv4(&ip4(a, b, c, d)));
            } else {
                assert!(is_private_ipv4(&ip4(a, b, c, d)), "{a}.{b}.{c}.{d}");
            }
        }
        assert!(!is_private_ipv4(&ip4(93, 184, 216, 34)));
        assert!(!is_private_ipv4(&ip4(8, 8, 8, 8)));

        for v6 in [
            "::", "::1", "fd00::1", "fe80::1", "fec0::1", "ff00::1",
            "::10.0.0.8", "::ffff:10.0.0.8", "64:ff9b::a00:8", "64:ff9b:1::1",
            "2002:0a00:0008::1", "2001:0::1", "2001:db8::1",
        ] {
            assert!(is_private_ipv6(v6), "{v6}");
        }
        assert!(!is_private_ipv6("2002:0808:0808::1"));
        assert!(!is_private_ipv6("2606:4700:4700::1111"));

        assert!(is_blocked_host(&ip4(255, 255, 255, 255)));
        assert!(is_blocked_host(&ip4(203, 0, 113, 7)));
        assert!(is_blocked_host(&ip4(198, 51, 100, 9)));
        assert!(is_blocked_host(&ip4(192, 0, 2, 5)));
        assert!(!is_blocked_host(&ip4(93, 184, 216, 34)));
    }

    #[tokio::test]
    async fn rejects_private_and_reserved_targets_and_allows_explicit_loopback() {
        let loop1 = format!("http://{}:1234", ip4(127, 0, 0, 1));
        let blocked_urls = vec![
            loop1.clone(),
            "http://localhost:1234".to_string(),
            format!("http://{}", ip4(10, 0, 0, 8)),
            "http://[::1]:8080".to_string(),
            "http://[fc00::1]".to_string(),
            "http://[fe80::1]".to_string(),
            "http://[::ffff:10.0.0.8]".to_string(),
            "http://[64:ff9b::a00:8]".to_string(),
            format!("http://{}", ip4(192, 0, 2, 10)),
            format!("http://{}", ip4(198, 51, 100, 10)),
        ];
        for u in &blocked_urls {
            assert!(validate_remote_url(u, &ValidateOptions::offline(false)).await.is_err(), "{u}");
        }
        assert!(validate_remote_url(&loop1, &ValidateOptions::local()).await.is_ok());
        assert!(validate_remote_url("http://localhost:1234", &ValidateOptions::local()).await.is_ok());
        let priv10 = format!("http://{}", ip4(10, 0, 0, 8));
        assert!(validate_remote_url(&priv10, &ValidateOptions::local()).await.is_err());
        assert!(validate_remote_url("http://user:pw@example.com", &ValidateOptions::offline(false)).await.is_err());
        assert!(validate_remote_url("https://example.com/#access_token=secret", &ValidateOptions::offline(false)).await.is_err());
        assert!(validate_remote_url("https://example.com/?access_token=secret", &ValidateOptions::offline(false)).await.is_err());
        assert!(validate_remote_url("https://example.com/?state=x", &ValidateOptions::offline(false)).await.is_err());
        assert!(validate_remote_url("file:///tmp/x", &ValidateOptions::offline(false)).await.is_err());
        assert!(validate_remote_url("https://example.com:8443", &ValidateOptions::offline(false)).await.is_ok());
        assert!(validate_remote_url("https://example.com", &ValidateOptions { require_port: true, ..ValidateOptions::offline(false) }).await.is_err());
        assert!(validate_remote_url("https://example.com:443", &ValidateOptions { require_port: true, ..ValidateOptions::offline(false) }).await.is_err());
    }

    #[tokio::test]
    async fn dns_all_results_must_be_public_and_loopback_exception_is_narrow() {
        let pub_v4 = ip4(93, 184, 216, 34);
        let mut opts = ValidateOptions {
            lookup: Some(fixed_lookup(vec![pub_v4.clone()])),
            ..ValidateOptions::default()
        };
        assert!(validate_remote_url("https://public.example", &opts).await.is_ok());

        opts.lookup = Some(fixed_lookup(vec![pub_v4.clone(), "fd00::1".into()]));
        assert!(validate_remote_url("https://public.example", &opts).await.is_err());
        opts.lookup = Some(fixed_lookup(vec![ip4(10, 0, 0, 8)]));
        assert!(validate_remote_url("https://public.example", &opts).await.is_err());
        opts.lookup = Some(fixed_lookup(vec![ip4(192, 0, 2, 55)]));
        assert!(validate_remote_url("https://public.example", &opts).await.is_err());
        opts.lookup = Some(Arc::new(|_| Box::pin(async { Ok(Vec::new()) })));
        assert!(validate_remote_url("https://public.example", &opts).await.is_err());
        opts.lookup = Some(Arc::new(|_| Box::pin(async { Err("offline".into()) })));
        assert!(validate_remote_url("https://broken.example", &opts).await.is_err());

        let local_opts = ValidateOptions {
            allow_localhost: true,
            lookup: Some(fixed_lookup(vec![ip4(127, 0, 0, 1)])),
            ..ValidateOptions::default()
        };
        let loop1 = format!("http://{}:1234", ip4(127, 0, 0, 1));
        assert!(validate_remote_url(&loop1, &local_opts).await.is_ok());
        assert!(validate_remote_url("https://remote.example", &local_opts).await.is_err());
    }

    #[test]
    fn redact_url_matches_javascript_url_semantics() {
        assert_eq!(
            redact_url("https://example.com/#access_token=secret"),
            "https://example.com/#[REDACTED]"
        );
        let r = redact_url("https://example.com/cb?access_token=abc&state=xyz&ok=1");
        assert!(r.contains("access_token=%5BREDACTED%5D"), "{r}");
        assert!(r.contains("state=%5BREDACTED%5D"), "{r}");
        assert!(r.contains("ok=1"), "{r}");
        assert!(!r.contains("abc") && !r.contains("xyz"), "{r}");
        assert_eq!(redact_url("not a url"), "[invalid-url]");
        assert!(!redact_url("https://user:s3cr3t@example.com/").contains("s3cr3t"));
    }
}
