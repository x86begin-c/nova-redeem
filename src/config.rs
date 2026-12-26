use reqwest::Url;
use sha2::{Digest, Sha256};
use std::{collections::HashMap, env, fs, io, net::IpAddr};

pub struct Settings {
    pub port: u16,
    pub domain: Option<String>,
    pub base: String,
    pub brand: String,
    pub secret: String,
    pub password: Option<[u8; 32]>,
}

fn allowed_origin(raw: &str) -> bool {
    let Ok(url) = Url::parse(raw) else {
        return false;
    };
    let local = url.host_str().is_some_and(|d| {
        d == "localhost"
            || d.trim_matches(['[', ']'])
                .parse::<IpAddr>()
                .is_ok_and(|ip| ip.is_loopback())
    });
    url.has_host()
        && url.username().is_empty()
        && url.password().is_none()
        && url.query().is_none()
        && url.fragment().is_none()
        && url.path() == "/"
        && (url.scheme() == "https" || (local && url.scheme() == "http"))
        && url.origin().ascii_serialization() == raw
}
fn valid_domain(s: &str) -> bool {
    s.len() <= 253
        && s.contains('.')
        && s.split('.').all(|p| {
            !p.is_empty()
                && p.len() <= 63
                && !p.starts_with('-')
                && !p.ends_with('-')
                && p.bytes().all(|b| b.is_ascii_alphanumeric() || b == b'-')
        })
}
impl Settings {
    pub fn load() -> Result<Self, &'static str> {
        let mut values = HashMap::new();
        match fs::read_to_string(".env") {
            Ok(text) => {
                for row in text.trim_start_matches('\u{feff}').lines() {
                    let line = row.trim();
                    if line.is_empty() || line.starts_with('#') {
                        continue;
                    }
                    let (k, v) = line
                        .split_once('=')
                        .ok_or("配置文件需按每行 KEY=value 编写")?;
                    if values
                        .insert(k.trim().to_string(), v.trim().to_string())
                        .is_some()
                    {
                        return Err("配置项重复");
                    }
                }
            }
            Err(e) if e.kind() == io::ErrorKind::NotFound => {}
            Err(_) => return Err("请检查 .env 权限和 UTF-8 编码"),
        }
        let get = |k: &str, d: &str| {
            env::var(k)
                .ok()
                .or_else(|| values.get(k).cloned())
                .unwrap_or_else(|| d.to_owned())
        };
        let port = get("REDEEM_PORT", "3887")
            .parse::<u16>()
            .ok()
            .filter(|n| *n > 0)
            .ok_or("端口无效")?;
        let domain = get("REDEEM_PUBLIC_HOST", "").to_ascii_lowercase();
        if !domain.is_empty() && !valid_domain(&domain) {
            return Err("REDEEM_PUBLIC_HOST 只填写域名");
        }
        let brand = get("REDEEM_NAME", "NovaCard");
        if brand.trim().is_empty()
            || brand.chars().count() > 32
            || brand.chars().any(|c| c.is_control() || "<>".contains(c))
        {
            return Err("请填写 1 至 32 字的站点名");
        }
        let base = get("NOVA_BASE", "http://127.0.0.1:3888")
            .trim_end_matches('/')
            .to_string();
        if !allowed_origin(&base) {
            return Err("NOVA_BASE 请填写规范 HTTPS 源站地址，本机联调可用 http://127.0.0.1:3888");
        }
        let secret = get("REDEEM_API_KEY", "");
        let pw = get("REDEEM_OPS_PASSWORD", "");
        let password = if secret.is_empty() && pw.is_empty() {
            None
        } else {
            if !(24..=192).contains(&pw.len()) || pw == secret || pw.chars().any(|c| c.is_control())
            {
                return Err("请设置 24 至 192 字节的独立随机运营密码");
            }
            let token = secret
                .strip_prefix("nc_local_")
                .or_else(|| secret.strip_prefix("nc_sandbox_"))
                .ok_or("请配置有效的分销密钥")?;
            if token.len() != 64 || !token.bytes().all(|v| v.is_ascii_hexdigit()) {
                return Err("分销密钥格式错误");
            }
            Some(Sha256::digest(pw.as_bytes()).into())
        };
        Ok(Self {
            port,
            domain: (!domain.is_empty()).then_some(domain),
            base,
            brand,
            secret,
            password,
        })
    }
}
#[cfg(test)]
mod tests {
    use super::*;
    #[test]
    fn base_urls() {
        for s in [
            "https://cards.example.test",
            "http://127.0.0.1:3888",
            "http://localhost:3888",
        ] {
            assert!(allowed_origin(s))
        }
        for s in [
            "file:///a",
            "https://example.test/x",
            "https://u:p@example.test",
            "http://example.test",
            "https://example.test?secret=1",
            "http://localhost.example.test",
            "https://example.test#test",
        ] {
            assert!(!allowed_origin(s))
        }
    }
    #[test]
    fn domains() {
        assert!(valid_domain("shop.example.test"));
        assert!(!valid_domain("shop.invalid/x"));
        assert!(!valid_domain("two..test"));
    }
}
