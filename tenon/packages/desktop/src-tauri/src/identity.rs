use std::path::PathBuf;
use std::sync::OnceLock;

#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum Channel {
    Dev,
    Beta,
    Prod,
}

pub struct Identity {
    pub channel: Channel,
    pub app_id: String,
    pub product_name: &'static str,
    pub scheme: &'static str,
    pub packaged: bool,
}

pub const LEGACY_DEV_APP_ID: &str = "ai.opencode.desktop.dev";

pub fn parse_channel(raw: Option<&str>) -> Channel {
    match raw {
        Some("beta") => Channel::Beta,
        Some("prod") | Some("latest") => Channel::Prod,
        _ => Channel::Dev,
    }
}

pub fn channel_name(channel: Channel) -> &'static str {
    match channel {
        Channel::Dev => "dev",
        Channel::Beta => "beta",
        Channel::Prod => "prod",
    }
}

pub fn identity() -> &'static Identity {
    static IDENTITY: OnceLock<Identity> = OnceLock::new();
    IDENTITY.get_or_init(|| {
        let packaged = !cfg!(debug_assertions);
        let channel = if packaged {
            parse_channel(option_env!("TENON_CHANNEL"))
        } else {
            Channel::Dev
        };
        let (base, product_name, scheme) = match channel {
            Channel::Dev => ("io.github.torriider97.tenonworkbench.dev", "Tenon Workbench Dev", "tenon-dev"),
            Channel::Beta => ("io.github.torriider97.tenonworkbench.beta", "Tenon Workbench Beta", "tenon-beta"),
            Channel::Prod => ("io.github.torriider97.tenonworkbench", "Tenon Workbench", "tenon"),
        };
        Identity {
            channel,
            app_id: if packaged { base.to_string() } else { format!("{base}.local") },
            product_name,
            scheme,
            packaged,
        }
    })
}

pub fn stable_database_name(channel: Channel, packaged: bool) -> Option<String> {
    if !packaged {
        return None;
    }
    Some(match channel {
        Channel::Prod => "tenon.db".to_string(),
        other => format!("tenon-{}.db", channel_name(other)),
    })
}

pub struct Paths {
    pub user_data: PathBuf,
    pub app_data: PathBuf,
    pub home: PathBuf,
    pub documents: PathBuf,
    pub downloads: PathBuf,
}

static PATHS: OnceLock<Paths> = OnceLock::new();

pub fn init_paths(user_data_override: Option<PathBuf>) -> &'static Paths {
    PATHS.get_or_init(|| {
        let home = dirs::home_dir().unwrap_or_else(|| PathBuf::from("."));
        let app_data = dirs::config_dir().unwrap_or_else(|| home.join(".config"));
        Paths {
            user_data: user_data_override.unwrap_or_else(|| app_data.join(&identity().app_id)),
            app_data,
            documents: dirs::document_dir().unwrap_or_else(|| home.join("Documents")),
            downloads: dirs::download_dir().unwrap_or_else(|| home.join("Downloads")),
            home,
        }
    })
}

pub fn paths() -> &'static Paths {
    PATHS.get().expect("paths initialised at startup")
}

pub fn version() -> &'static str {
    env!("CARGO_PKG_VERSION")
}

pub fn platform() -> &'static str {
    if cfg!(target_os = "windows") {
        "win32"
    } else if cfg!(target_os = "macos") {
        "darwin"
    } else {
        "linux"
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn parses_channels_like_the_package_scripts() {
        assert_eq!(parse_channel(Some("latest")), Channel::Prod);
        assert_eq!(parse_channel(Some("beta")), Channel::Beta);
        assert_eq!(parse_channel(Some("nonsense")), Channel::Dev);
        assert_eq!(parse_channel(None), Channel::Dev);
    }

    #[test]
    fn names_the_database_per_channel_only_when_packaged() {
        assert_eq!(stable_database_name(Channel::Prod, true).as_deref(), Some("tenon.db"));
        assert_eq!(stable_database_name(Channel::Beta, true).as_deref(), Some("tenon-beta.db"));
        assert_eq!(stable_database_name(Channel::Dev, false), None);
    }
}
