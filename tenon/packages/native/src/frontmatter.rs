use napi::{Env, JsObject, JsString};
use napi_derive::napi;
use tenon_engine::frontmatter::{self, Failure, WriteFailure};

use crate::wiki::{string, units};

#[napi(
    ts_return_type = "{ data: string; content: number } | { failure: \"rejected\" | \"yaml\" | \"engine\" | \"shape\" | \"json\" | \"range\"; message: string }"
)]
pub fn frontmatter_parse(env: Env, source: JsString) -> napi::Result<JsObject> {
    let mut result = env.create_object()?;
    match frontmatter::parse(&units(source)?) {
        Ok(parsed) => {
            result.set_named_property("data", env.create_string(&parsed.data)?)?;
            result.set_named_property("content", env.create_uint32(parsed.content as u32)?)?;
        }
        Err(failure) => {
            let (kind, message) = match failure {
                Failure::Rejected(reason) => ("rejected", env.create_string(reason)?),
                Failure::Yaml(message) => ("yaml", string(&env, &message)?),
                Failure::Engine(message) => ("engine", string(&env, &message)?),
                Failure::Shape(message) => ("shape", string(&env, &message)?),
                Failure::Json(start, end) => {
                    ("json", env.create_string(&format!("{start}:{end}"))?)
                }
                Failure::Depth => (
                    "range",
                    env.create_string("Maximum call stack size exceeded.")?,
                ),
            };
            result.set_named_property("failure", env.create_string(kind)?)?;
            result.set_named_property("message", message)?;
        }
    }
    Ok(result)
}

#[napi(
    ts_return_type = "string | { failure: \"kind\" | \"date\" | \"range\" | \"input\"; message: string }"
)]
pub fn frontmatter_stringify(env: Env, data: JsString) -> napi::Result<napi::JsUnknown> {
    match frontmatter::stringify(&units(data)?) {
        Ok(text) => Ok(string(&env, &text)?.into_unknown()),
        Err(failure) => {
            let (kind, message) = match failure {
                WriteFailure::Kind(message) => ("kind", string(&env, &message)?),
                WriteFailure::InvalidDate => ("date", env.create_string("Invalid Date")?),
                WriteFailure::Depth => (
                    "range",
                    env.create_string("Maximum call stack size exceeded.")?,
                ),
                WriteFailure::Input => ("input", env.create_string("invalid front matter data")?),
            };
            let mut result = env.create_object()?;
            result.set_named_property("failure", env.create_string(kind)?)?;
            result.set_named_property("message", message)?;
            Ok(result.into_unknown())
        }
    }
}
