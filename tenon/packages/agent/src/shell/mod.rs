mod arity;
mod choose;
mod prompt;
mod run;
mod scan;

pub use choose::{acceptable, name, Lookup};
pub use prompt::{describe, Setting};
pub use run::{run, Finished, Job};
pub use scan::{resolve, scan, Scan};

const SERVER_CREDENTIALS: [&str; 10] = [
    "TENON_SERVER_PASSWORD",
    "TENON_SERVER_USERNAME",
    "OPENCODE_SERVER_PASSWORD",
    "OPENCODE_SERVER_USERNAME",
    "TENON_MAIL_URL",
    "TENON_MAIL_TOKEN",
    "TENON_BROWSER_URL",
    "TENON_BROWSER_TOKEN",
    "TENON_GOOGLE_CLIENT_ID",
    "TENON_GOOGLE_CLIENT_SECRET",
];

fn is_server_credential(name: &str) -> bool {
    SERVER_CREDENTIALS.contains(&name.to_uppercase().as_str())
}

fn is_powershell(name: &str) -> bool {
    matches!(name, "powershell" | "pwsh")
}
