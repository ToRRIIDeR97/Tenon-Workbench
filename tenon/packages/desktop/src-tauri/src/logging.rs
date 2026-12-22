use crate::identity::{identity, paths, platform, version};
use serde_json::{json, Value};
use std::collections::HashMap;
use std::fs::{self, File, OpenOptions};
use std::io::Write;
use std::path::{Path, PathBuf};
use std::sync::{Mutex, OnceLock};
use std::time::{Duration, Instant, SystemTime};

const MAX_LOG_AGE_DAYS: u64 = 7;
const MAX_FILE_SIZE: u64 = 5 * 1024 * 1024;
const EXPORT_WINDOW: Duration = Duration::from_secs(24 * 60 * 60);
const MAX_EXPORT_FILE_SIZE: u64 = 50 * 1024 * 1024;

#[derive(Clone, Copy)]
pub enum Level {
    Info,
    Warn,
    Error,
}

struct Logger {
    root: PathBuf,
    run: PathBuf,
    files: Mutex<HashMap<String, File>>,
}

static LOGGER: OnceLock<Logger> = OnceLock::new();
static PROCESS_START: OnceLock<Instant> = OnceLock::new();

pub fn mark_process_start() {
    PROCESS_START.get_or_init(Instant::now);
}

pub fn since_process_start() -> u128 {
    PROCESS_START.get_or_init(Instant::now).elapsed().as_millis()
}

pub fn init() {
    let root = paths().user_data.join("logs");
    let run = root.join(stamp());
    let _ = fs::create_dir_all(&run);
    cleanup(&root);
    let _ = LOGGER.set(Logger { root, run, files: Mutex::new(HashMap::new()) });
}

pub fn root() -> Option<&'static Path> {
    LOGGER.get().map(|logger| logger.root.as_path())
}

pub fn run_dir() -> Option<&'static Path> {
    LOGGER.get().map(|logger| logger.run.as_path())
}

pub fn info(message: &str, extra: Value) {
    write("main", message, extra, Level::Info)
}

pub fn warn(message: &str, extra: Value) {
    write("main", message, extra, Level::Warn)
}

pub fn error(message: &str, extra: Value) {
    write("main", message, extra, Level::Error)
}

pub fn write(name: &str, message: &str, extra: Value, level: Level) {
    let Some(logger) = LOGGER.get() else { return };
    let scope = safe_log_name(name);
    let level_name = match level {
        Level::Info => "info",
        Level::Warn => "warn",
        Level::Error => "error",
    };
    let now = chrono::Local::now().format("%Y-%m-%d %H:%M:%S%.3f");
    let suffix = if extra.is_null() { String::new() } else { format!(" {extra}") };
    let line = format!("[{now}] [{level_name}] ({scope}) {message}{suffix}\n");
    if !identity().packaged {
        eprint!("{line}");
    }
    let Ok(mut files) = logger.files.lock() else { return };
    let path = logger.run.join(format!("{scope}.log"));
    if fs::metadata(&path).map(|meta| meta.len() > MAX_FILE_SIZE).unwrap_or(false) {
        files.remove(&scope);
        let _ = fs::rename(&path, logger.run.join(format!("{scope}.old.log")));
    }
    if !files.contains_key(&scope) {
        let Ok(file) = OpenOptions::new().create(true).append(true).open(&path) else { return };
        files.insert(scope.clone(), file);
    }
    if let Some(file) = files.get_mut(&scope) {
        let _ = file.write_all(line.as_bytes());
    }
}

pub fn safe_log_name(name: &str) -> String {
    let cleaned: String = name
        .chars()
        .map(|c| if c.is_ascii_alphanumeric() || c == '_' || c == '.' || c == '-' { c } else { '_' })
        .collect();
    if cleaned.is_empty() {
        "main".to_string()
    } else {
        cleaned
    }
}

fn stamp() -> String {
    chrono::Utc::now().format("%Y%m%dT%H%M%S").to_string()
}

fn cleanup(root: &Path) {
    let cutoff = SystemTime::now() - Duration::from_secs(MAX_LOG_AGE_DAYS * 24 * 60 * 60);
    let Ok(entries) = fs::read_dir(root) else { return };
    for entry in entries.flatten() {
        let Ok(meta) = entry.metadata() else { continue };
        if meta.modified().map(|time| time < cutoff).unwrap_or(false) {
            let path = entry.path();
            let _ = if meta.is_dir() { fs::remove_dir_all(path) } else { fs::remove_file(path) };
        }
    }
}

pub fn server_log_roots() -> Vec<PathBuf> {
    let xdg_data = std::env::var_os("XDG_DATA_HOME")
        .filter(|value| !value.is_empty())
        .map(PathBuf::from)
        .unwrap_or_else(|| paths().home.join(".local").join("share"));
    let mut roots = vec![
        xdg_data.join("tenon-workbench").join("log"),
        paths().user_data.join("tenon-workbench").join("log"),
    ];
    roots.dedup();
    roots
}

pub fn export_debug_logs() -> Result<PathBuf, String> {
    let output = paths().downloads.join(format!("tenon-debug-{}.zip", stamp()));
    write("main", "exporting debug logs", json!({ "output": output }), Level::Info);
    let file = File::create(&output).map_err(|error| error.to_string())?;
    let mut zip = zip::ZipWriter::new(file);
    let options = zip::write::SimpleFileOptions::default().compression_method(zip::CompressionMethod::Deflated);
    let manifest = serde_json::to_vec_pretty(&manifest()).unwrap_or_default();
    zip.start_file("manifest.json", options).map_err(|error| error.to_string())?;
    zip.write_all(&manifest).map_err(|error| error.to_string())?;
    let mut entries = root().map(|dir| collect(dir, "desktop")).unwrap_or_default();
    for (index, dir) in server_log_roots().iter().enumerate() {
        entries.extend(collect(dir, &format!("server-{}", index + 1)));
    }
    for (name, path) in entries {
        let Ok(data) = fs::read(&path) else { continue };
        if zip.start_file(name, options).is_ok() {
            let _ = zip.write_all(&data);
        }
    }
    zip.finish().map_err(|error| error.to_string())?;
    let _ = crate::platform::reveal(&output);
    Ok(output)
}

fn manifest() -> Value {
    json!({
        "generated": chrono::Utc::now().to_rfc3339_opts(chrono::SecondsFormat::Millis, true),
        "version": version(),
        "name": identity().product_name,
        "packaged": identity().packaged,
        "platform": platform(),
        "arch": std::env::consts::ARCH,
        "host": "tauri",
        "uptime": since_process_start() as f64 / 1000.0,
        "userData": paths().user_data,
        "logs": root(),
        "currentRun": run_dir(),
        "serverLogs": server_log_roots(),
    })
}

fn collect(dir: &Path, prefix: &str) -> Vec<(String, PathBuf)> {
    let cutoff = SystemTime::now() - EXPORT_WINDOW;
    let mut result = Vec::new();
    let mut stack = vec![dir.to_path_buf()];
    while let Some(current) = stack.pop() {
        let Ok(entries) = fs::read_dir(&current) else { continue };
        for entry in entries.flatten() {
            let path = entry.path();
            let Ok(meta) = entry.metadata() else { continue };
            if meta.is_dir() {
                stack.push(path);
                continue;
            }
            if meta.modified().map(|time| time < cutoff).unwrap_or(true) || meta.len() > MAX_EXPORT_FILE_SIZE {
                continue;
            }
            let name = path.to_string_lossy();
            if name.ends_with(".heapsnapshot") || name.ends_with(".netlog") {
                continue;
            }
            let relative = path.strip_prefix(dir).unwrap_or(&path).to_string_lossy().replace('\\', "/");
            result.push((format!("{prefix}/{relative}"), path));
        }
    }
    result
}

#[cfg(test)]
mod tests {
    use super::safe_log_name;

    #[test]
    fn keeps_log_names_to_safe_characters() {
        assert_eq!(safe_log_name("server"), "server");
        assert_eq!(safe_log_name("a/b c"), "a_b_c");
        assert_eq!(safe_log_name(""), "main");
    }
}
