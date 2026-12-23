mod arity;
mod choose;
mod prompt;
mod run;
mod scan;

pub use choose::{acceptable, name, Lookup};
pub use prompt::{describe, Setting};
pub use run::{run, Finished, Job};
pub use scan::{resolve, scan, Scan};

fn is_powershell(name: &str) -> bool {
    matches!(name, "powershell" | "pwsh")
}
