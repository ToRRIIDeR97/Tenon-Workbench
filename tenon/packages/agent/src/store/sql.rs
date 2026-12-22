use rusqlite::types::{Type, Value as Cell};
use rusqlite::{params_from_iter, Connection, Row};
use serde_json::Value;
use tenon_engine::json::stringify;

use super::{Data, Result, StoreError};

pub type Columns = Vec<(&'static str, Cell)>;

pub fn json(row: &Row, index: usize) -> rusqlite::Result<Value> {
    let text = row.get_ref(index)?.as_str()?;
    serde_json::from_str(text)
        .map_err(|error| rusqlite::Error::FromSqlConversionFailure(index, Type::Text, error.into()))
}

pub fn text(data: &Data) -> String {
    stringify(&Value::Object(data.clone()))
}

pub fn number(value: f64) -> Cell {
    if value.fract() == 0.0 && value.abs() < 9_007_199_254_740_992.0 {
        Cell::Integer(value as i64)
    } else {
        Cell::Real(value)
    }
}

pub fn cell(value: &Value) -> Cell {
    match value {
        Value::Null => Cell::Null,
        Value::Bool(flag) => Cell::Integer(i64::from(*flag)),
        Value::Number(value) => number(value.as_f64().unwrap_or_default()),
        Value::String(text) => Cell::Text(text.clone()),
        value => Cell::Text(stringify(value)),
    }
}

pub fn insert(db: &Connection, table: &str, columns: Columns, conflict: &str) -> Result<usize> {
    let names: Vec<_> = columns.iter().map(|(name, _)| *name).collect();
    let marks = vec!["?"; names.len()].join(", ");
    let statement = format!(
        "INSERT INTO {table} ({}) VALUES ({marks}) {conflict}",
        names.join(", ")
    );
    let cells = columns.into_iter().map(|(_, cell)| cell);
    Ok(db
        .prepare_cached(&statement)?
        .execute(params_from_iter(cells))?)
}

pub fn update_thread(db: &Connection, id: &str, columns: Columns) -> Result<usize> {
    let names: Vec<_> = columns
        .iter()
        .map(|(name, _)| format!("{name} = ?"))
        .collect();
    let statement = format!("UPDATE session SET {} WHERE id = ?", names.join(", "));
    let cells = columns
        .into_iter()
        .map(|(_, cell)| cell)
        .chain([Cell::Text(id.to_owned())]);
    Ok(db
        .prepare_cached(&statement)?
        .execute(params_from_iter(cells))?)
}

pub fn stored_path(path: &str) -> String {
    if cfg!(windows) {
        path.replace('\\', "/")
    } else {
        path.to_owned()
    }
}

pub fn stored_directory(path: &str) -> Result<String> {
    let path = stored_path(path);
    let drive = path.as_bytes();
    let absolute = path.is_empty()
        || path.starts_with('/')
        || (cfg!(windows)
            && drive.len() > 2
            && drive[0].is_ascii_alphabetic()
            && &drive[1..3] == b":/");
    absolute.then_some(path).ok_or(StoreError::RelativePath)
}
