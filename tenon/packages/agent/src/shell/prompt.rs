use serde_json::Value;

use super::is_powershell;

const DESCRIPTIONS: &str = include_str!("descriptions.json");

pub struct Setting<'a> {
    pub os: &'a str,
    pub shell: &'a str,
    pub temporary: &'a str,
    pub max_lines: f64,
    pub max_bytes: f64,
    pub timeout: f64,
}

pub fn describe(setting: &Setting) -> String {
    let key = match setting.shell {
        "cmd" => "cmd".into(),
        name if is_powershell(name) && setting.os == "win32" => format!("{name} on Windows"),
        name if is_powershell(name) => name.to_owned(),
        _ => "bash".into(),
    };
    let descriptions: Value = serde_json::from_str(DESCRIPTIONS).unwrap_or_default();
    let mut rest = descriptions[key.as_str()].as_str().unwrap_or_default();
    let number = tenon_engine::json::js_number;
    let mut out = String::with_capacity(rest.len());
    while let Some((before, after)) = rest.split_once("{{") {
        let (slot, after) = after.split_once("}}").unwrap_or((after, ""));
        out += before;
        match slot {
            "os" => out += setting.os,
            "shell" => out += setting.shell,
            "tmp" => out += setting.temporary,
            "lines" => out += &number(setting.max_lines),
            "bytes" => out += &number(setting.max_bytes),
            _ => out += &number(setting.timeout),
        }
        rest = after;
    }
    out + rest
}
