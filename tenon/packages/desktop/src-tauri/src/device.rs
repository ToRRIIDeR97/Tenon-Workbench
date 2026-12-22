use serde_json::{json, Value};
use std::path::{Path, PathBuf};
use std::time::Duration;

const EXE: &str = if cfg!(windows) { ".exe" } else { "" };

fn present(value: Option<String>) -> Option<String> {
    value.filter(|value| !value.trim().is_empty())
}

pub fn sdk_root_candidates(android_home: Option<String>, sdk_root: Option<String>, local_app_data: Option<String>, home: &Path) -> Vec<PathBuf> {
    let fallback = if cfg!(windows) {
        present(local_app_data).map(|dir| PathBuf::from(dir).join("Android").join("Sdk"))
    } else if home.as_os_str().is_empty() {
        None
    } else if cfg!(target_os = "macos") {
        Some(home.join("Library").join("Android").join("sdk"))
    } else {
        Some(home.join("Android").join("Sdk"))
    };
    [present(android_home).map(PathBuf::from), present(sdk_root).map(PathBuf::from), fallback].into_iter().flatten().filter(|dir| dir.is_absolute()).collect()
}

fn sdk_root() -> Option<PathBuf> {
    let home = dirs::home_dir().unwrap_or_default();
    sdk_root_candidates(std::env::var("ANDROID_HOME").ok(), std::env::var("ANDROID_SDK_ROOT").ok(), std::env::var("LOCALAPPDATA").ok(), &home)
        .into_iter()
        .find(|dir| dir.join("platform-tools").join(format!("adb{EXE}")).exists())
}

fn adb_path() -> Option<PathBuf> {
    sdk_root().map(|root| root.join("platform-tools").join(format!("adb{EXE}")))
}

fn emulator_path() -> Option<PathBuf> {
    sdk_root().map(|root| root.join("emulator").join(format!("emulator{EXE}"))).filter(|file| file.exists())
}

async fn run(file: &Path, args: &[&str], timeout: Duration) -> Result<Vec<u8>, String> {
    let mut command = tokio::process::Command::new(file);
    command.args(args).stdin(std::process::Stdio::null()).kill_on_drop(true);
    crate::platform::hide_console(&mut command);
    let output = tokio::time::timeout(timeout, command.output()).await.map_err(|_| format!("Command failed: {} {}", file.display(), args.join(" ")))?.map_err(|error| error.to_string())?;
    if !output.status.success() {
        let stderr = String::from_utf8_lossy(&output.stderr).trim().to_string();
        return Err(if stderr.is_empty() { format!("Command failed: {} {}", file.display(), args.join(" ")) } else { stderr });
    }
    Ok(output.stdout)
}

async fn run_default(file: &Path, args: &[&str]) -> Result<Vec<u8>, String> {
    run(file, args, Duration::from_secs(15)).await
}

fn which(name: &str) -> Option<PathBuf> {
    crate::platform::which(name)
}

pub fn parse_adb_devices(out: &str) -> Vec<Value> {
    out.split('\n')
        .skip(1)
        .filter_map(|line| {
            let mut parts = line.split_whitespace();
            let id = parts.next()?;
            let state = parts.next()?;
            let model = parts.find_map(|part| part.strip_prefix("model:")).map(|model| model.replace('_', " "));
            Some(json!({ "platform": "android", "id": id, "state": state, "name": model.unwrap_or_else(|| id.to_string()) }))
        })
        .collect()
}

pub fn parse_simctl(out: &str) -> Result<Vec<Value>, String> {
    let value: Value = serde_json::from_str(out).map_err(|error| error.to_string())?;
    Ok(value
        .get("devices")
        .and_then(Value::as_object)
        .into_iter()
        .flatten()
        .filter(|(runtime, _)| runtime.contains("iOS"))
        .flat_map(|(_, devices)| devices.as_array().cloned().unwrap_or_default())
        .filter(|device| device.get("isAvailable") != Some(&Value::Bool(false)))
        .map(|device| json!({ "platform": "ios", "id": device["udid"], "name": device["name"], "state": device["state"] }))
        .collect())
}

pub async fn status() -> Value {
    let adb = adb_path();
    let emulator = emulator_path();
    let mac = cfg!(target_os = "macos");
    let android = async {
        match &adb {
            Some(adb) => run_default(adb, &["devices", "-l"]).await.map(|out| parse_adb_devices(&String::from_utf8_lossy(&out))).unwrap_or_default(),
            None => Vec::new(),
        }
    };
    let avds = async {
        match &emulator {
            Some(emulator) => run_default(emulator, &["-list-avds"])
                .await
                .map(|out| String::from_utf8_lossy(&out).split('\n').map(str::trim).filter(|line| !line.is_empty()).map(str::to_string).collect())
                .unwrap_or_default(),
            None => Vec::<String>::new(),
        }
    };
    let ios = async {
        if !mac {
            return Vec::new();
        }
        run_default(Path::new("xcrun"), &["simctl", "list", "devices", "-j"]).await.ok().and_then(|out| parse_simctl(&String::from_utf8_lossy(&out)).ok()).unwrap_or_default()
    };
    let (android, avds, ios) = futures_util::join!(android, avds, ios);
    let idb = mac && which("idb").is_some();
    json!({
        "android": { "sdk": adb.is_some(), "devices": android, "avds": avds },
        "ios": { "supported": mac, "devices": ios, "input": idb },
    })
}

fn require_adb() -> Result<PathBuf, String> {
    adb_path().ok_or_else(|| "Android tools weren't found. Install the Android SDK platform-tools, or set ANDROID_HOME.".into())
}

fn require_mac() -> Result<(), String> {
    if cfg!(target_os = "macos") {
        Ok(())
    } else {
        Err("The iOS Simulator only runs on macOS.".into())
    }
}

fn word(value: &str, extra: &[char]) -> bool {
    !value.is_empty() && value.chars().all(|c| c.is_ascii_alphanumeric() || c == '_' || extra.contains(&c))
}

pub async fn boot(platform: &str, id: &str) -> Result<(), String> {
    if platform == "android" {
        let emulator = emulator_path().ok_or("The Android emulator isn't installed. Add it with the Android SDK Manager.")?;
        if !word(id, &['.', '-']) {
            return Err("That isn't an Android virtual device name.".into());
        }
        let mut command = std::process::Command::new(emulator);
        command.args(["-avd", id]).stdin(std::process::Stdio::null()).stdout(std::process::Stdio::null()).stderr(std::process::Stdio::null());
        crate::platform::hide_console_std(&mut command);
        command.spawn().map_err(|error| error.to_string())?;
        return Ok(());
    }
    require_mac()?;
    match run_default(Path::new("xcrun"), &["simctl", "boot", id]).await {
        Err(error) if !error.to_lowercase().contains("current state: booted") => Err(error),
        _ => Ok(()),
    }
}

pub async fn screenshot(platform: &str, id: &str) -> Result<Vec<u8>, String> {
    if platform == "android" {
        return run(&require_adb()?, &["-s", id, "exec-out", "screencap", "-p"], Duration::from_secs(10)).await;
    }
    require_mac()?;
    let file = std::env::temp_dir().join(format!("tenon-sim-{}.png", chrono::Utc::now().timestamp_millis()));
    let path = file.to_string_lossy().to_string();
    run_default(Path::new("xcrun"), &["simctl", "io", id, "screenshot", &path]).await?;
    let png = std::fs::read(&file).map_err(|error| error.to_string())?;
    let _ = std::fs::remove_file(&file);
    Ok(png)
}

fn coordinate(value: &Value) -> String {
    value.as_f64().filter(|value| value.is_finite()).map(|value| value.round().max(0.0) as i64).unwrap_or(0).to_string()
}

pub fn android_text(text: &str) -> String {
    text.chars()
        .map(|c| {
            if c.is_ascii_alphanumeric() || matches!(c, '_' | '.' | '@' | ':' | '/' | '-') {
                c.to_string()
            } else if c == ' ' {
                "%s".into()
            } else {
                format!("\\{c}")
            }
        })
        .collect()
}

fn android_key(key: &str) -> &'static str {
    match key {
        "back" => "KEYCODE_BACK",
        "enter" => "KEYCODE_ENTER",
        _ => "KEYCODE_HOME",
    }
}

pub fn input_commands(platform: &str, id: &str, input: &Value) -> Result<Vec<Vec<String>>, String> {
    let kind = input.get("kind").and_then(Value::as_str).filter(|kind| matches!(*kind, "tap" | "swipe" | "text" | "key")).ok_or("Device input must be a tap, swipe, text or key.")?;
    let key = input.get("key").and_then(Value::as_str);
    if kind == "key" && !matches!(key, Some("home" | "back" | "enter")) {
        return Err("Device keys are home, back and enter.".into());
    }
    let text = input.get("text").and_then(Value::as_str);
    if kind == "text" && text.is_none() {
        return Err("Device text must be a string.".into());
    }
    let (x, y) = (coordinate(&input["x"]), coordinate(&input["y"]));
    let (to_x, to_y) = (coordinate(&input["toX"]), coordinate(&input["toY"]));
    let owned = |parts: &[&str]| parts.iter().map(|part| part.to_string()).collect::<Vec<_>>();
    if platform == "android" {
        let adb = |parts: &[&str]| [owned(&["-s", id, "shell", "input"]), owned(parts)].concat();
        return Ok(match kind {
            "tap" => vec![adb(&["tap", &x, &y])],
            "swipe" => vec![adb(&["swipe", &x, &y, &to_x, &to_y, "300"])],
            "key" => vec![adb(&["keyevent", android_key(key.unwrap_or_default())])],
            _ => {
                let text = text.unwrap_or_default();
                let chars: Vec<char> = text.chars().collect();
                let lone_cr = chars.iter().enumerate().any(|(index, c)| *c == '\r' && chars.get(index + 1) != Some(&'\n'));
                if lone_cr || chars.iter().any(|c| !(matches!(*c, '\x20'..='\x7e') || *c == '\r' || *c == '\n')) {
                    return Err("Android can only type printable ASCII text and line breaks. Remove accents, emoji and other characters.".into());
                }
                if text.is_empty() {
                    return Ok(Vec::new());
                }
                text.replace("\r\n", "\n")
                    .split('\n')
                    .enumerate()
                    .flat_map(|(index, line)| {
                        let mut out = Vec::new();
                        if index > 0 {
                            out.push(adb(&["keyevent", "KEYCODE_ENTER"]));
                        }
                        if !line.is_empty() {
                            out.push(adb(&["text", &android_text(line)]));
                        }
                        out
                    })
                    .collect()
            }
        });
    }
    let idb = |parts: &[&str]| [owned(&["ui"]), owned(parts)].concat();
    Ok(match kind {
        "tap" => vec![idb(&["tap", "--udid", id, &x, &y])],
        "swipe" => vec![idb(&["swipe", "--udid", id, &x, &y, &to_x, &to_y])],
        "text" => {
            let text = text.unwrap_or_default();
            if text.is_empty() {
                Vec::new()
            } else {
                vec![idb(&["text", "--udid", id, text])]
            }
        }
        _ => match key {
            Some("back") => return Err("The iOS Simulator has no Back button. Use Home, or tap the app's own back control.".into()),
            Some("enter") => vec![idb(&["key", "--udid", id, "40"])],
            _ => vec![idb(&["button", "--udid", id, "HOME"])],
        },
    })
}

pub async fn input(platform: &str, id: &str, input: &Value) -> Result<(), String> {
    let commands = input_commands(platform, id, input)?;
    if commands.is_empty() {
        return Ok(());
    }
    let tool = if platform == "android" {
        require_adb()?
    } else {
        require_mac()?;
        which("idb").ok_or("Taps on the iOS Simulator need idb (brew install idb-companion, pipx install fb-idb).")?
    };
    for args in commands {
        let refs: Vec<&str> = args.iter().map(String::as_str).collect();
        run_default(&tool, &refs).await?;
    }
    Ok(())
}

pub async fn install_app(platform: &str, id: &str, file: &str) -> Result<(), String> {
    let timeout = Duration::from_secs(180);
    if platform == "android" {
        return run(&require_adb()?, &["-s", id, "install", "-r", file], timeout).await.map(|_| ());
    }
    require_mac()?;
    run(Path::new("xcrun"), &["simctl", "install", id, file], timeout).await.map(|_| ())
}

pub async fn launch_app(platform: &str, id: &str, app: &str) -> Result<(), String> {
    if !word(app, &['.']) {
        return Err("App IDs look like com.example.app.".into());
    }
    if platform == "android" {
        return run_default(&require_adb()?, &["-s", id, "shell", "monkey", "-p", app, "-c", "android.intent.category.LAUNCHER", "1"]).await.map(|_| ());
    }
    require_mac()?;
    run_default(Path::new("xcrun"), &["simctl", "launch", id, app]).await.map(|_| ())
}

pub async fn logs(platform: &str, id: &str, lines: usize) -> Result<String, String> {
    if platform == "android" {
        let count = lines.to_string();
        return run_default(&require_adb()?, &["-s", id, "logcat", "-d", "-t", &count]).await.map(|out| String::from_utf8_lossy(&out).to_string());
    }
    require_mac()?;
    let out = run(Path::new("xcrun"), &["simctl", "spawn", id, "log", "show", "--last", "2m", "--style", "compact"], Duration::from_secs(30)).await?;
    let text = String::from_utf8_lossy(&out).to_string();
    let all: Vec<&str> = text.split('\n').collect();
    Ok(all[all.len().saturating_sub(lines)..].join("\n"))
}

pub async fn tool(name: &str, args: &Value, notify: impl Fn(Value)) -> Result<Value, String> {
    let status = status().await;
    if name == "device_list" {
        return Ok(json!({ "text": crate::browser::json_text(&status) }));
    }
    let running: Vec<Value> = status["android"]["devices"]
        .as_array()
        .into_iter()
        .flatten()
        .filter(|device| device["state"] == "device")
        .chain(status["ios"]["devices"].as_array().into_iter().flatten().filter(|device| device["state"] == "Booted"))
        .cloned()
        .collect();
    let target = running.iter().find(|device| device["id"] == args["device"]).or_else(|| running.first()).ok_or("No device is running. Start one from the Device tab, or call device_list.")?;
    let platform = target["platform"].as_str().unwrap_or_default();
    let id = target["id"].as_str().unwrap_or_default();
    notify(json!({ "tool": name, "platform": platform, "id": id }));
    let number = |key: &str| args.get(key).and_then(Value::as_f64).filter(|value| value.is_finite()).unwrap_or(0.0);
    match name {
        "device_screenshot" => {
            use base64::Engine;
            return Ok(json!({ "image": base64::engine::general_purpose::STANDARD.encode(screenshot(platform, id).await?) }));
        }
        "device_logs" => {
            let lines = number("lines");
            return Ok(json!({ "text": logs(platform, id, if lines == 0.0 { 200 } else { lines.max(0.0) as usize }).await? }));
        }
        "device_tap" => input(platform, id, &json!({ "kind": "tap", "x": number("x"), "y": number("y") })).await?,
        "device_swipe" => input(platform, id, &json!({ "kind": "swipe", "x": number("x"), "y": number("y"), "toX": number("to_x"), "toY": number("to_y") })).await?,
        "device_type" => {
            let text = match args.get("text") {
                None | Some(Value::Null) => String::new(),
                Some(Value::String(text)) => text.clone(),
                Some(other) => other.to_string(),
            };
            input(platform, id, &json!({ "kind": "text", "text": text })).await?
        }
        "device_key" => {
            let key = match args["key"].as_str() {
                Some(key @ ("back" | "enter")) => key,
                _ => "home",
            };
            input(platform, id, &json!({ "kind": "key", "key": key })).await?
        }
        "device_install" => install_app(platform, id, args["path"].as_str().unwrap_or_default()).await?,
        "device_launch" => launch_app(platform, id, args["app"].as_str().unwrap_or_default()).await?,
        _ => return Err(format!("Unknown tool: {name}")),
    }
    Ok(json!({ "text": format!("Done on {}.", target["name"].as_str().unwrap_or_default()) }))
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn parses_device_lists() {
        let adb = parse_adb_devices("List of devices attached\nemulator-5554 device product:x model:Pixel_7 device:y\n\n");
        assert_eq!(adb[0]["name"], "Pixel 7");
        let ios = parse_simctl(r#"{"devices":{"com.apple.CoreSimulator.SimRuntime.iOS-18-0":[{"udid":"A","name":"iPhone","state":"Shutdown"},{"udid":"B","name":"x","state":"Shutdown","isAvailable":false}],"watchOS":[{"udid":"C","name":"w","state":"Booted"}]}}"#).unwrap();
        assert_eq!(ios.len(), 1);
        assert_eq!(ios[0]["id"], "A");
    }

    #[test]
    fn builds_input_commands() {
        let text = input_commands("android", "e", &json!({ "kind": "text", "text": "hi there\nok" })).unwrap();
        assert_eq!(text.len(), 3);
        assert_eq!(text[0].last().unwrap(), "hi%sthere");
        assert_eq!(text[1].last().unwrap(), "KEYCODE_ENTER");
        assert!(input_commands("android", "e", &json!({ "kind": "text", "text": "é" })).is_err());
        assert_eq!(input_commands("ios", "u", &json!({ "kind": "tap", "x": 1.6, "y": -3 })).unwrap()[0], vec!["ui", "tap", "--udid", "u", "2", "0"]);
        assert!(input_commands("ios", "u", &json!({ "kind": "key", "key": "back" })).is_err());
        assert_eq!(android_text("a&b"), "a\\&b");
    }
}
