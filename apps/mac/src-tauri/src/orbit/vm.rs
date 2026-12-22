//! Guest routing and authenticated access to Orbit services.
use crate::processor::{Failure, Selection};
use reqwest::{Method, RequestBuilder};
use std::path::Path;
use url::{Host, Url};

pub struct Door {
    base: String,
    key: String,
}

pub fn model_env() -> std::path::PathBuf {
    crate::settings::home().join(".config/orbit/model.env")
}

/// Use the same route at launch, on settings edits and for each capture.
pub fn select_if_configured(selection: &mut Selection, path: &Path) -> bool {
    if Door::read(path).is_none() {
        return false;
    }
    if selection.processor_id == crate::processor::LOCAL {
        selection.processor_id = super::ORBIT.into();
        selection.destination_key = super::DEFAULT_GATEWAY.into();
    }
    selection.processor_id == super::ORBIT
}

impl Door {
    pub fn read(path: &Path) -> Option<Self> {
        let file = std::fs::read_to_string(path).ok()?;
        let get = |name| {
            file.lines()
                .filter_map(|line| line.split_once('='))
                .find(|(k, _)| *k == name)
                .map(|(_, v)| v.trim().to_owned())
                .filter(|v| !v.is_empty())
        };
        Some(Self { base: get("ORBIT_SERVICES_URL")?, key: get("ORBIT_MODEL_KEY")? })
    }

    pub(super) fn request(&self, method: Method, path: &[&str]) -> Result<RequestBuilder, Failure> {
        let invalid = || Failure::Permanent("Invalid Orbit services URL in model.env.".into());
        let mut url = Url::parse(&self.base).map_err(|_| invalid())?;
        let private = matches!(url.host(), Some(Host::Ipv4(ip)) if ip.is_private() || cfg!(test) && ip.is_loopback());
        if !(url.scheme() == "https" || url.scheme() == "http" && private)
            || !url.username().is_empty()
            || url.password().is_some()
            || url.query().is_some()
            || url.fragment().is_some()
        {
            return Err(invalid());
        }
        url.path_segments_mut()
            .map_err(|_| invalid())?
            .pop_if_empty()
            .extend(["api", "v1", "annotations"])
            .extend(path);
        Ok(crate::http::short().request(method, url).bearer_auth(&self.key))
    }

    pub(super) fn contains_key(&self, value: &str) -> bool {
        value.contains(&self.key)
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn vm_mode_limits_http_to_private_ipv4() {
        let allowed = |base: &str| Door { base: base.into(), key: "fake".into() }.request(Method::POST, &[]).is_ok();
        for base in ["https://example.test", "http://192.168.64.1:8319", "http://10.1.2.3", "http://172.31.0.1"] {
            assert!(allowed(base));
        }
        for base in [
            "http://localhost",
            "http://example.test",
            "http://[::1]",
            "http://172.32.0.1",
            "http://169.254.1.2",
            "http://user@192.168.64.1",
            "http://192.168.64.1/?query",
            "https://example.test/#fragment",
        ] {
            assert!(!allowed(base));
        }
    }
}
