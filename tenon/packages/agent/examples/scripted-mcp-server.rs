use std::fs::{read_to_string, OpenOptions};
use std::io::{stdin, stdout, BufRead, Write};
use std::path::{Path, PathBuf};
use std::time::Duration;

use serde_json::{json, Value};

fn record(log: &Path, value: &Value) {
    let mut options = OpenOptions::new();
    let mut file = options.create(true).append(true).open(log).unwrap();
    writeln!(file, "{value}").unwrap();
}

fn main() {
    let args: Vec<String> = std::env::args().collect();
    let file = PathBuf::from(&args[1]);
    let script: Value = serde_json::from_str(&read_to_string(&file).unwrap()).unwrap();
    let mut rules = script["rules"].as_array().unwrap().clone();
    let name = file.file_name().unwrap().to_str().unwrap();
    let log = file.with_file_name(format!("log-{name}"));
    let hidden = std::env::var_os("TENON_SERVER_PASSWORD").is_some();
    let place = std::env::current_dir().unwrap();
    let given = std::env::var("GIVEN").ok();
    record(
        &log,
        &json!({ "cwd": place, "args": args[2..], "given": given, "hidden": hidden }),
    );
    eprintln!("ready");
    for line in stdin().lock().lines() {
        let message: Value = serde_json::from_str(&line.unwrap()).unwrap();
        record(&log, &message);
        let key = format!("rpc:{}", message["method"].as_str().unwrap_or("reply"));
        let rule = rules
            .iter_mut()
            .find(|rule| rule["on"] == key.as_str() && rule["times"].as_u64() != Some(0));
        let Some(rule) = rule else {
            continue;
        };
        if let Some(times) = rule["times"].as_u64() {
            rule["times"] = (times - 1).into();
        }
        if let Some(delay) = rule["delay"].as_u64() {
            std::thread::sleep(Duration::from_millis(delay));
        }
        let mut out = stdout().lock();
        for item in rule["lines"].as_array().into_iter().flatten() {
            let item = item.as_str().unwrap();
            writeln!(out, "{}", item.replace("$ID", &message["id"].to_string())).unwrap();
        }
        out.flush().unwrap();
        if rule["exit"] == true {
            return;
        }
    }
    record(&log, &json!("ended"));
}
