use std::collections::HashSet;

use napi::{Env, JsObject, JsString};
use napi_derive::napi;
use tenon_engine::knowledge::wiki_links;

pub(crate) fn units(value: JsString) -> napi::Result<Vec<u16>> {
    let mut units = value.into_utf16()?.as_slice().to_vec();
    if units.last() == Some(&0) {
        units.pop();
    }
    Ok(units)
}

fn key_set(keys: Vec<JsString>) -> napi::Result<HashSet<Vec<u16>>> {
    keys.into_iter().map(units).collect()
}

pub(crate) fn string(env: &Env, units: &[u16]) -> napi::Result<JsString> {
    if units.iter().all(|unit| *unit < 0x100) {
        let bytes: Vec<u8> = units.iter().map(|unit| *unit as u8).collect();
        return env.create_string_latin1(&bytes);
    }
    env.create_string_utf16(units)
}

fn strings(env: &Env, values: &[Vec<u16>]) -> napi::Result<JsObject> {
    let mut array = env.create_array_with_length(values.len())?;
    for (at, value) in values.iter().enumerate() {
        array.set_element(at as u32, string(env, value)?)?;
    }
    Ok(array)
}

#[napi(ts_return_type = "Array<{ index: number; length: number; reference: string; key: string }>")]
pub fn wiki_links(env: Env, body: JsString) -> napi::Result<JsObject> {
    let body = units(body)?;
    let found = wiki_links::links(&body);
    let mut array = env.create_array_with_length(found.len())?;
    for (at, link) in found.iter().enumerate() {
        let reference = &body[link.reference.0..link.reference.1];
        let mut item = env.create_object()?;
        item.set_named_property("index", env.create_uint32(link.index as u32)?)?;
        item.set_named_property("length", env.create_uint32(link.length as u32)?)?;
        item.set_named_property("reference", string(&env, reference)?)?;
        item.set_named_property("key", string(&env, &wiki_links::target_key(reference))?)?;
        array.set_element(at as u32, item)?;
    }
    Ok(array)
}

#[napi(ts_return_type = "string[]")]
pub fn wiki_backlinks(env: Env, body: JsString, radius: i64) -> napi::Result<JsObject> {
    let body = units(body)?;
    let flat: Vec<Vec<u16>> = wiki_links::backlinks(&body, radius)
        .into_iter()
        .flat_map(|(key, snippet)| [key, snippet])
        .collect();
    strings(&env, &flat)
}

#[napi]
pub fn wiki_links_to(body: JsString, keys: Vec<JsString>) -> napi::Result<i64> {
    let body = units(body)?;
    Ok(wiki_links::links_to(&body, &key_set(keys)?).map_or(-1, |index| index as i64))
}

#[napi(ts_return_type = "{ body: string; count: number } | null")]
pub fn wiki_rewrite_links(
    env: Env,
    body: JsString,
    keys: Vec<JsString>,
    target: JsString,
) -> napi::Result<Option<JsObject>> {
    let body = units(body)?;
    let Some((next, count)) = wiki_links::rewrite(&body, &key_set(keys)?, &units(target)?) else {
        return Ok(None);
    };
    let mut result = env.create_object()?;
    result.set_named_property("body", string(&env, &next)?)?;
    result.set_named_property("count", env.create_uint32(count as u32)?)?;
    Ok(Some(result))
}

#[napi(ts_return_type = "string")]
pub fn wiki_snippet(
    env: Env,
    window: JsString,
    before: bool,
    after: bool,
) -> napi::Result<JsString> {
    string(&env, &wiki_links::compact(&units(window)?, before, after))
}

#[napi(ts_return_type = "string[]")]
pub fn wiki_page_keys(env: Env, path: JsString, title: JsString) -> napi::Result<JsObject> {
    strings(&env, &wiki_links::page_keys(&units(path)?, &units(title)?))
}

#[napi(ts_return_type = "string")]
pub fn wiki_target_key(env: Env, reference: JsString) -> napi::Result<JsString> {
    string(&env, &wiki_links::target_key(&units(reference)?))
}

#[napi(ts_return_type = "string")]
pub fn wiki_normalize(env: Env, value: JsString) -> napi::Result<JsString> {
    string(&env, &wiki_links::normalize(&units(value)?))
}
