mod partial;
mod schema;

use serde_json::{json, Value};

use super::prompt::is_url;
use super::{read, unsupported, valid, Ask, Broken, Draft, Format, Fresh, Made, Step};
use crate::json::stringify;
use crate::llm::{FinishReason, Usage};
use crate::sessions::{accept, maybe, need, Shape};
use crate::turn::schema::js_text;
use crate::turn::{Fields, Model};
use partial::Partial;
use schema::Fault;

#[derive(Debug, Clone, Copy, PartialEq)]
pub enum Cloud {
    Gemini,
    Vertex,
}

impl Cloud {
    fn key(self, model: &Model) -> &'static str {
        match self {
            Cloud::Gemini if !model.provider_id.contains("vertex") => "google",
            _ => "vertex",
        }
    }

    fn vertex(self, model: &Model) -> bool {
        self == Cloud::Vertex || model.provider_id.starts_with("google.vertex.")
    }
}

const TEXT: Shape = Shape::Text;
const NUMBER: Shape = Shape::Number;
const BOOL: Shape = Shape::Bool;
static ANY: Shape = Shape::Any;
static TEXT_REF: Shape = Shape::Text;
static NUMBER_REF: Shape = Shape::Number;
static BOOL_REF: Shape = Shape::Bool;
const TEXT_OR_NULL: Shape = Shape::Nullable(&TEXT_REF);
const NUMBER_OR_NULL: Shape = Shape::Nullable(&NUMBER_REF);
const BOOL_OR_NULL: Shape = Shape::Nullable(&BOOL_REF);
static TEXTS: Shape = Shape::List(&TEXT_REF);
static NUMBERS: Shape = Shape::List(&NUMBER_REF);
const TEXTS_OR_NULL: Shape = Shape::Nullable(&TEXTS);
const NUMBERS_OR_NULL: Shape = Shape::Nullable(&NUMBERS);

const THRESHOLD: Shape = Shape::One(&[
    "HARM_BLOCK_THRESHOLD_UNSPECIFIED",
    "BLOCK_LOW_AND_ABOVE",
    "BLOCK_MEDIUM_AND_ABOVE",
    "BLOCK_ONLY_HIGH",
    "BLOCK_NONE",
    "OFF",
]);
static MODALITY: Shape = Shape::One(&["TEXT", "IMAGE"]);
static SAFETY: Shape = Shape::Object(&[
    need(
        "category",
        Shape::One(&[
            "HARM_CATEGORY_UNSPECIFIED",
            "HARM_CATEGORY_HATE_SPEECH",
            "HARM_CATEGORY_DANGEROUS_CONTENT",
            "HARM_CATEGORY_HARASSMENT",
            "HARM_CATEGORY_SEXUALLY_EXPLICIT",
            "HARM_CATEGORY_CIVIC_INTEGRITY",
        ]),
    ),
    need("threshold", THRESHOLD),
]);
const IMAGE: Shape = Shape::Object(&[
    maybe(
        "aspectRatio",
        Shape::One(&[
            "1:1", "2:3", "3:2", "3:4", "4:3", "4:5", "5:4", "9:16", "16:9", "21:9", "1:8", "8:1",
            "1:4", "4:1",
        ]),
    ),
    maybe("imageSize", Shape::One(&["1K", "2K", "4K", "512"])),
    maybe(
        "personGeneration",
        Shape::One(&[
            "PERSON_GENERATION_UNSPECIFIED",
            "ALLOW_ALL",
            "ALLOW_ADULT",
            "ALLOW_NONE",
        ]),
    ),
    maybe(
        "prominentPeople",
        Shape::One(&[
            "PROMINENT_PEOPLE_UNSPECIFIED",
            "ALLOW_PROMINENT_PEOPLE",
            "BLOCK_PROMINENT_PEOPLE",
        ]),
    ),
    maybe(
        "imageOutputOptions",
        Shape::Object(&[
            maybe("mimeType", Shape::One(&["image/jpeg", "image/png"])),
            maybe("compressionQuality", NUMBER),
        ]),
    ),
]);
static SETTINGS: Shape = Shape::Object(&[
    maybe("responseModalities", Shape::List(&MODALITY)),
    maybe(
        "thinkingConfig",
        Shape::Object(&[
            maybe("thinkingBudget", NUMBER),
            maybe("includeThoughts", BOOL),
            maybe(
                "thinkingLevel",
                Shape::One(&["minimal", "low", "medium", "high"]),
            ),
        ]),
    ),
    maybe("cachedContent", TEXT),
    maybe("structuredOutputs", BOOL),
    maybe("safetySettings", Shape::List(&SAFETY)),
    maybe("threshold", THRESHOLD),
    maybe("audioTimestamp", BOOL),
    maybe("labels", Shape::Map(&TEXT_REF)),
    maybe(
        "mediaResolution",
        Shape::One(&[
            "MEDIA_RESOLUTION_UNSPECIFIED",
            "MEDIA_RESOLUTION_LOW",
            "MEDIA_RESOLUTION_MEDIUM",
            "MEDIA_RESOLUTION_HIGH",
        ]),
    ),
    maybe("imageConfig", IMAGE),
    maybe(
        "retrievalConfig",
        Shape::Object(&[maybe(
            "latLng",
            Shape::Object(&[need("latitude", NUMBER), need("longitude", NUMBER)]),
        )]),
    ),
    maybe("streamFunctionCallArguments", BOOL),
    maybe("serviceTier", Shape::One(&["standard", "flex", "priority"])),
    maybe("continuationToken", TEXT),
    maybe(
        "sharedRequestType",
        Shape::One(&["priority", "flex", "standard"]),
    ),
    maybe("requestType", Shape::One(&["shared"])),
]);

fn settings(options: &Fields, key: &str) -> Result<Value, String> {
    for key in [key, "google"] {
        let given = options.get(key).filter(|given| !given.is_null());
        if let Some(given) = given {
            let valid = accept(given.clone(), &SETTINGS);
            return valid.ok_or_else(|| format!("invalid {key} provider options"));
        }
    }
    Ok(json!({}))
}

fn is_newest(id: &str) -> bool {
    let id = id.to_lowercase();
    let versioned = |name: &str, prefix: &str| {
        let rest = name.strip_prefix(prefix);
        rest.is_some_and(|rest| rest.is_empty() || rest.starts_with(['.', '-']))
    };
    let older = |name: &str| {
        let old = ["gemini-1", "gemini-2", "gemini-robotics-er-1.5"];
        old.iter().any(|prefix| versioned(name, prefix))
    };
    let last = id.rsplit('/').next().unwrap_or_default();
    let mut names = id.split('/');
    names.clone().any(|name| name.starts_with("gemini-"))
        && !names.any(older)
        && !matches!(last, "gemini-pro" | "gemini-pro-vision")
}

fn own<'a>(part: &'a Value, key: &str) -> &'a Value {
    let options = &part["providerOptions"];
    let names = [key, "google", "googleVertex", "vertex"];
    let mut found = names.iter().map(|name| &options[*name]);
    found
        .find(|options| !options.is_null())
        .unwrap_or(&Value::Null)
}

fn signature(part: &Value, key: &str) -> Option<String> {
    let given = &own(part, key)["thoughtSignature"];
    (!given.is_null()).then(|| js_text(given))
}

fn parts(message: &Value) -> impl Iterator<Item = &Value> {
    message["content"].as_array().into_iter().flatten()
}

struct Writer {
    key: &'static str,
    newest: bool,
    ids: bool,
}

impl Writer {
    fn user(&self, part: &Value) -> Value {
        if part["type"] == "text" {
            return json!({ "text": part["text"] });
        }
        let media = match part["mediaType"].as_str() {
            Some("image/*") => "image/jpeg",
            media => media.unwrap_or_default(),
        };
        match part["data"].as_str().unwrap_or_default() {
            url if is_url(url) => json!({ "fileData": { "mimeType": media, "fileUri": url } }),
            data => json!({ "inlineData": { "mimeType": media, "data": data } }),
        }
    }

    fn assistant(&self, message: &Value) -> Result<Vec<Value>, String> {
        let mut out = Vec::new();
        let mut signed = false;
        for part in parts(message) {
            let mut signature = signature(part, self.key);
            let kind = part["type"].as_str().unwrap_or_default();
            let mut made = match kind {
                "text" | "reasoning" if part["text"] == "" => continue,
                "text" => json!({ "text": part["text"] }),
                "reasoning" => json!({ "text": part["text"], "thought": true }),
                "file" => {
                    let data = part["data"].as_str().unwrap_or_default();
                    if is_url(data) {
                        let what = "File data URLs in assistant messages are not supported";
                        return Err(unsupported(what));
                    }
                    let inline = json!({ "mimeType": part["mediaType"], "data": data });
                    let mut made = json!({ "inlineData": inline });
                    if own(part, self.key)["thought"] == true {
                        made["thought"] = true.into();
                    }
                    made
                }
                "tool-call" => {
                    signed |= signature.is_some();
                    if signature.is_none() && self.newest && !signed {
                        signature = Some("skip_thought_signature_validator".to_owned());
                    }
                    let input = &part["input"];
                    let input = input.as_str().and_then(|text| read(text).ok());
                    let mut call = self.named(part);
                    call["args"] = input.unwrap_or_else(|| part["input"].clone());
                    json!({ "functionCall": call })
                }
                _ => continue,
            };
            if let Some(signature) = signature {
                made["thoughtSignature"] = signature.into();
            }
            out.push(made);
        }
        Ok(out)
    }

    fn named(&self, part: &Value) -> Value {
        let mut out = json!({});
        if self.ids && !part["toolCallId"].is_null() {
            out["id"] = part["toolCallId"].clone();
        }
        out["name"] = part["toolName"].clone();
        out
    }

    fn answer(&self, part: &Value, content: Option<Value>) -> Value {
        let mut out = self.named(part);
        out["response"] = json!({ "name": part["toolName"] });
        if let Some(content) = content {
            out["response"]["content"] = content;
        }
        out
    }

    fn result(&self, part: &Value, out: &mut Vec<Value>) {
        let output = &part["output"];
        let mut push = |answer: Value| out.push(json!({ "functionResponse": answer }));
        if output["type"] == "execution-denied" {
            let reason = output["reason"].as_str();
            let reason = reason.unwrap_or("Tool call execution denied.");
            return push(self.answer(part, Some(reason.into())));
        }
        if output["type"] != "content" {
            return push(self.answer(part, output.get("value").cloned()));
        }
        let items = output["value"].as_array().into_iter().flatten();
        let is_data = |item: &Value| item["type"] == "image-data" || item["type"] == "file-data";
        let inline = |item: &Value| {
            let data = json!({ "mimeType": item["mediaType"], "data": item["data"] });
            json!({ "inlineData": data })
        };
        if self.newest {
            let (files, texts): (Vec<&Value>, Vec<&Value>) = items.partition(|item| is_data(item));
            let texts: Vec<String> = texts
                .into_iter()
                .map(|item| match item["type"] == "text" {
                    true => item["text"].as_str().unwrap_or_default().to_owned(),
                    false => stringify(item),
                })
                .collect();
            let text = match texts.is_empty() {
                true => "Tool executed successfully.".to_owned(),
                false => texts.join("\n"),
            };
            let mut answer = self.answer(part, Some(text.into()));
            if !files.is_empty() {
                answer["parts"] = files.into_iter().map(inline).collect();
            }
            return push(answer);
        }
        for item in items {
            if item["type"] == "text" {
                let answer = self.answer(part, Some(item["text"].clone()));
                out.push(json!({ "functionResponse": answer }));
            } else if is_data(item) {
                let media = item["mediaType"].as_str().unwrap_or_default();
                let image = media.split('/').next() == Some("image");
                let kind = if image { "image" } else { "file" };
                let note =
                    format!("Tool executed successfully and returned this {kind} as a response");
                out.push(inline(item));
                out.push(json!({ "text": note }));
            } else {
                out.push(json!({ "text": stringify(item) }));
            }
        }
    }

    fn contents(&self, prompt: &[Value]) -> Result<(Vec<Value>, Vec<Value>), String> {
        let (mut system, mut contents) = (Vec::new(), Vec::new());
        let mut begun = false;
        for message in prompt {
            let role = message["role"].as_str().unwrap_or_default();
            if role == "system" {
                if begun {
                    let what =
                        "system messages are only supported at the beginning of the conversation";
                    return Err(unsupported(what));
                }
                system.push(json!({ "text": message["content"] }));
                continue;
            }
            begun = true;
            let (role, made) = match role {
                "user" => ("user", parts(message).map(|part| self.user(part)).collect()),
                "assistant" => match self.assistant(message)? {
                    made if made.is_empty() => continue,
                    made => ("model", made),
                },
                _ => {
                    let mut made = Vec::new();
                    let results = parts(message).filter(|part| part["type"] == "tool-result");
                    results.for_each(|part| self.result(part, &mut made));
                    ("user", made)
                }
            };
            contents.push(json!({ "role": role, "parts": made }));
        }
        Ok((system, contents))
    }
}

fn tool(tool: &Value) -> Result<Value, String> {
    let description = tool["description"].as_str().unwrap_or_default();
    let mut out = json!({ "name": tool["name"], "description": description });
    match schema::convert(&tool["inputSchema"]) {
        Ok(Some(parameters)) => out["parameters"] = parameters,
        Ok(None) => {}
        Err(Fault::Recursive) => out["parametersJsonSchema"] = tool["inputSchema"].clone(),
        Err(Fault::Refused(message)) => return Err(message.to_owned()),
    }
    Ok(out)
}

fn tool_config(ask: &Ask, settings: &Value, vertex: bool) -> Option<Value> {
    let mut out = json!({});
    if !ask.tools.is_empty() {
        let strict = ask.tools.iter().any(|tool| tool["strict"] == true);
        let mode = match ask.tool_choice {
            Some("none") => "NONE",
            Some("required") => "ANY",
            _ if strict => "VALIDATED",
            _ => "AUTO",
        };
        out["functionCallingConfig"] = json!({ "mode": mode });
    }
    if vertex && settings["streamFunctionCallArguments"] == true {
        out["functionCallingConfig"]["streamFunctionCallArguments"] = true.into();
    }
    if let Some(retrieval) = settings.get("retrievalConfig") {
        out["retrievalConfig"] = retrieval.clone();
    }
    Some(out).filter(|out| *out != json!({}))
}

fn generation(ask: &Ask, settings: &Value, vertex: bool) -> Value {
    let number = |value: Option<f64>| value.map(Value::from);
    let given = |name: &str| settings.get(name).cloned();
    let mut draft = Draft::default();
    draft.set("maxOutputTokens", number(ask.max_output_tokens));
    draft.set("temperature", number(ask.temperature));
    draft.set("topK", number(ask.top_k));
    draft.set("topP", number(ask.top_p));
    let timestamp = given("audioTimestamp").filter(|given| *given == true);
    draft.set("audioTimestamp", timestamp);
    for name in ["responseModalities", "thinkingConfig", "mediaResolution"] {
        draft.set(name, given(name));
    }
    let mut image = given("imageConfig");
    if let Some(image) = image.as_mut().and_then(Value::as_object_mut) {
        if !vertex {
            image.retain(|name, _| name == "aspectRatio" || name == "imageSize");
        }
    }
    draft.set("imageConfig", image);
    draft.done()
}

pub fn request(cloud: Cloud, ask: &Ask) -> Result<Made, String> {
    let id = ask.model.api.id.as_str();
    let vertex = cloud.vertex(ask.model);
    let key = cloud.key(ask.model);
    let settings = settings(ask.options, key)?;
    let writer = Writer {
        key,
        newest: is_newest(id),
        ids: !vertex,
    };
    let (mut system, mut contents) = writer.contents(ask.prompt)?;
    if id.to_lowercase().starts_with("gemma-") {
        let texts = system.iter().filter_map(|part| part["text"].as_str());
        let text = texts.collect::<Vec<_>>().join("\n\n") + "\n\n";
        let first = contents.first_mut().filter(|first| first["role"] == "user");
        let first = first.and_then(|first| first["parts"].as_array_mut());
        if let Some(parts) = first.filter(|_| !system.is_empty()) {
            parts.insert(0, json!({ "text": text }));
        }
        system.clear();
    }
    let given = |name: &str| settings.get(name).cloned();
    let safety = given("safetySettings").or_else(|| {
        let threshold = settings.get("threshold")?;
        let categories = [
            "HARM_CATEGORY_HATE_SPEECH",
            "HARM_CATEGORY_DANGEROUS_CONTENT",
            "HARM_CATEGORY_HARASSMENT",
            "HARM_CATEGORY_SEXUALLY_EXPLICIT",
        ];
        let safety = categories.map(|name| json!({ "category": name, "threshold": threshold }));
        Some(safety.to_vec().into())
    });
    let mut tools = None;
    if !ask.tools.is_empty() {
        let declared: Value = ask.tools.iter().map(tool).collect::<Result<_, _>>()?;
        tools = Some(json!([{ "functionDeclarations": declared }]));
    }

    let mut draft = Draft::default();
    let generation = generation(ask, &settings, vertex);
    draft.set("generationConfig", Some(generation));
    draft.set("contents", Some(contents.into()));
    let system = Some(system).filter(|system| !system.is_empty());
    let system = system.map(|parts| json!({ "parts": parts }));
    draft.set("systemInstruction", system);
    draft.set("safetySettings", safety);
    draft.set("tools", tools);
    draft.set("toolConfig", tool_config(ask, &settings, vertex));
    draft.set("cachedContent", given("cachedContent"));
    draft.set("labels", given("labels"));
    let tier = given("serviceTier").filter(|_| !vertex);
    draft.set("serviceTier", tier);
    draft.set("continuationToken", given("continuationToken"));

    let mut headers = Vec::new();
    for (name, from) in [
        ("X-Vertex-AI-LLM-Shared-Request-Type", "sharedRequestType"),
        ("X-Vertex-AI-LLM-Request-Type", "requestType"),
    ] {
        if let Some(value) = settings[from].as_str().filter(|_| vertex) {
            headers.push((name.to_owned(), value.to_owned()));
        }
    }
    Ok(Made {
        body: stringify(&draft.done()),
        headers,
    })
}

pub fn continued(body: &str, token: &str) -> Option<String> {
    let mut body: Value = read(body).ok()?;
    body["continuationToken"] = token.into();
    Some(stringify(&body))
}

const PROBLEM: Shape = Shape::Object(&[
    need("code", NUMBER_OR_NULL),
    need("message", TEXT),
    need("status", TEXT),
    maybe("details", Shape::Nullable(&DETAILS)),
]);
static DETAILS: Shape = Shape::List(&ANY);
static PROBLEM_REF: Shape = PROBLEM;
static ERROR: Shape = Shape::Object(&[need("error", PROBLEM)]);

pub fn refusal(body: Value) -> Option<String> {
    let error = accept(body, &ERROR)?;
    error["error"]["message"].as_str().map(str::to_owned)
}

static PIECE: Shape = Shape::Object(&[
    need("jsonPath", TEXT),
    maybe("stringValue", TEXT_OR_NULL),
    maybe("numberValue", NUMBER_OR_NULL),
    maybe("boolValue", BOOL_OR_NULL),
    maybe("nullValue", Shape::Any),
    maybe("willContinue", BOOL_OR_NULL),
]);
static PIECES: Shape = Shape::List(&PIECE);
static CODE: Shape = Shape::Object(&[need("language", TEXT), need("code", TEXT)]);
static CODE_RESULT: Shape = Shape::Object(&[need("outcome", TEXT), maybe("output", TEXT_OR_NULL)]);
static PART: Shape = Shape::First(&[
    Shape::Object(&[
        need(
            "functionCall",
            Shape::Object(&[
                maybe("id", TEXT_OR_NULL),
                maybe("name", TEXT_OR_NULL),
                maybe("args", Shape::Any),
                maybe("partialArgs", Shape::Nullable(&PIECES)),
                maybe("willContinue", BOOL_OR_NULL),
            ]),
        ),
        maybe("thoughtSignature", TEXT_OR_NULL),
    ]),
    Shape::Object(&[
        need(
            "inlineData",
            Shape::Object(&[need("mimeType", TEXT), need("data", TEXT)]),
        ),
        maybe("thought", BOOL_OR_NULL),
        maybe("thoughtSignature", TEXT_OR_NULL),
    ]),
    Shape::Object(&[
        need(
            "toolCall",
            Shape::Object(&[need("toolType", TEXT), need("id", TEXT)]),
        ),
        maybe("thoughtSignature", TEXT_OR_NULL),
    ]),
    Shape::Object(&[
        need(
            "toolResponse",
            Shape::Object(&[need("toolType", TEXT), need("id", TEXT)]),
        ),
        maybe("thoughtSignature", TEXT_OR_NULL),
    ]),
    Shape::Object(&[
        maybe("executableCode", Shape::Nullable(&CODE)),
        maybe("codeExecutionResult", Shape::Nullable(&CODE_RESULT)),
        maybe("text", TEXT_OR_NULL),
        maybe("thought", BOOL_OR_NULL),
        maybe("thoughtSignature", TEXT_OR_NULL),
    ]),
]);
static PARTS: Shape = Shape::List(&PART);
static CONTENT: Shape = Shape::Object(&[maybe("parts", Shape::Nullable(&PARTS))]);
static RATING: Shape = Shape::Object(&[
    maybe("category", TEXT_OR_NULL),
    maybe("probability", TEXT_OR_NULL),
    maybe("probabilityScore", NUMBER_OR_NULL),
    maybe("severity", TEXT_OR_NULL),
    maybe("severityScore", NUMBER_OR_NULL),
    maybe("blocked", BOOL_OR_NULL),
]);
static RATINGS: Shape = Shape::List(&RATING);
static WEB: Shape = Shape::Object(&[need("uri", TEXT), maybe("title", TEXT_OR_NULL)]);
static PICTURE: Shape = Shape::Object(&[
    need("sourceUri", TEXT),
    need("imageUri", TEXT),
    maybe("title", TEXT_OR_NULL),
    maybe("domain", TEXT_OR_NULL),
]);
static NOTE_LIST: Shape = Shape::Object(&[maybe("values", TEXTS_OR_NULL)]);
static NOTE: Shape = Shape::Object(&[
    need("key", TEXT),
    maybe("stringValue", TEXT_OR_NULL),
    maybe("numericValue", NUMBER_OR_NULL),
    maybe("stringListValue", Shape::Nullable(&NOTE_LIST)),
]);
static NOTES: Shape = Shape::List(&NOTE);
static RETRIEVED: Shape = Shape::Object(&[
    maybe("uri", TEXT_OR_NULL),
    maybe("title", TEXT_OR_NULL),
    maybe("text", TEXT_OR_NULL),
    maybe("fileSearchStore", TEXT_OR_NULL),
    maybe("customMetadata", Shape::Nullable(&NOTES)),
]);
static PLACE: Shape = Shape::Object(&[
    maybe("uri", TEXT_OR_NULL),
    maybe("title", TEXT_OR_NULL),
    maybe("text", TEXT_OR_NULL),
    maybe("placeId", TEXT_OR_NULL),
]);
static SOURCE: Shape = Shape::Object(&[
    maybe("web", Shape::Nullable(&WEB)),
    maybe("image", Shape::Nullable(&PICTURE)),
    maybe("retrievedContext", Shape::Nullable(&RETRIEVED)),
    maybe("maps", Shape::Nullable(&PLACE)),
]);
static SOURCES: Shape = Shape::List(&SOURCE);
static SEGMENT: Shape = Shape::Object(&[
    maybe("startIndex", NUMBER_OR_NULL),
    maybe("endIndex", NUMBER_OR_NULL),
    maybe("text", TEXT_OR_NULL),
]);
static SUPPORT: Shape = Shape::Object(&[
    maybe("segment", Shape::Nullable(&SEGMENT)),
    maybe("segment_text", TEXT_OR_NULL),
    maybe("groundingChunkIndices", NUMBERS_OR_NULL),
    maybe("supportChunkIndices", NUMBERS_OR_NULL),
    maybe("confidenceScores", NUMBERS_OR_NULL),
    maybe("confidenceScore", NUMBERS_OR_NULL),
]);
static SUPPORTS: Shape = Shape::List(&SUPPORT);
static ENTRY: Shape = Shape::Object(&[need("renderedContent", TEXT)]);
static RETRIEVAL: Shape = Shape::First(&[
    Shape::Object(&[need("webDynamicRetrievalScore", NUMBER)]),
    Shape::Object(&[]),
]);
static GROUNDING: Shape = Shape::Object(&[
    maybe("webSearchQueries", TEXTS_OR_NULL),
    maybe("imageSearchQueries", TEXTS_OR_NULL),
    maybe("retrievalQueries", TEXTS_OR_NULL),
    maybe("searchEntryPoint", Shape::Nullable(&ENTRY)),
    maybe("groundingChunks", Shape::Nullable(&SOURCES)),
    maybe("groundingSupports", Shape::Nullable(&SUPPORTS)),
    maybe("retrievalMetadata", Shape::Nullable(&RETRIEVAL)),
]);
static LINK: Shape = Shape::Object(&[need("retrievedUrl", TEXT), need("urlRetrievalStatus", TEXT)]);
static LINKS: Shape = Shape::List(&LINK);
static CONTEXT: Shape = Shape::Object(&[maybe("urlMetadata", Shape::Nullable(&LINKS))]);
static CANDIDATE: Shape = Shape::Object(&[
    maybe("content", Shape::Nullable(&CONTENT)),
    maybe("finishReason", TEXT_OR_NULL),
    maybe("finishMessage", TEXT_OR_NULL),
    maybe("continuationToken", TEXT_OR_NULL),
    maybe("safetyRatings", Shape::Nullable(&RATINGS)),
    maybe("groundingMetadata", Shape::Nullable(&GROUNDING)),
    maybe("urlContextMetadata", Shape::Nullable(&CONTEXT)),
]);
static CANDIDATES: Shape = Shape::List(&CANDIDATE);
static DETAIL: Shape = Shape::Object(&[need("modality", TEXT), need("tokenCount", NUMBER)]);
static TOKEN_DETAILS: Shape = Shape::List(&DETAIL);
const TOKEN_DETAILS_OR_NULL: Shape = Shape::Nullable(&TOKEN_DETAILS);
static USAGE: Shape = Shape::Object(&[
    maybe("cachedContentTokenCount", NUMBER_OR_NULL),
    maybe("thoughtsTokenCount", NUMBER_OR_NULL),
    maybe("promptTokenCount", NUMBER_OR_NULL),
    maybe("candidatesTokenCount", NUMBER_OR_NULL),
    maybe("toolUsePromptTokenCount", NUMBER_OR_NULL),
    maybe("totalTokenCount", NUMBER_OR_NULL),
    maybe("trafficType", TEXT_OR_NULL),
    maybe("serviceTier", TEXT_OR_NULL),
    maybe("promptTokensDetails", TOKEN_DETAILS_OR_NULL),
    maybe("cacheTokensDetails", TOKEN_DETAILS_OR_NULL),
    maybe("candidatesTokensDetails", TOKEN_DETAILS_OR_NULL),
    maybe("toolUsePromptTokensDetails", TOKEN_DETAILS_OR_NULL),
]);
static FEEDBACK: Shape = Shape::Object(&[
    maybe("blockReason", TEXT_OR_NULL),
    maybe("safetyRatings", Shape::Nullable(&RATINGS)),
]);
static CHUNK: Shape = Shape::Object(&[
    maybe("error", Shape::Nullable(&PROBLEM_REF)),
    maybe("responseId", TEXT_OR_NULL),
    maybe("candidates", Shape::Nullable(&CANDIDATES)),
    maybe("usageMetadata", Shape::Nullable(&USAGE)),
    maybe("promptFeedback", Shape::Nullable(&FEEDBACK)),
]);

fn status(name: &str) -> Option<u16> {
    Some(match name {
        "CANCELLED" => 499,
        "INVALID_ARGUMENT" | "FAILED_PRECONDITION" | "OUT_OF_RANGE" => 400,
        "DEADLINE_EXCEEDED" => 504,
        "NOT_FOUND" => 404,
        "ALREADY_EXISTS" | "ABORTED" => 409,
        "PERMISSION_DENIED" => 403,
        "UNAUTHENTICATED" => 401,
        "RESOURCE_EXHAUSTED" => 429,
        "UNIMPLEMENTED" => 501,
        "UNKNOWN" | "INTERNAL" | "DATA_LOSS" => 500,
        "UNAVAILABLE" => 503,
        _ => return None,
    })
}

fn failed(error: &Value) -> Broken {
    let named = || status(error["status"].as_str().unwrap_or_default());
    let status = match error["code"].as_f64() {
        Some(code) => Some(code as u16),
        None => named(),
    };
    Broken::Refused {
        message: error["message"].as_str().unwrap_or_default().to_owned(),
        status,
        body: stringify(&json!({ "error": error })),
        retryable: status.is_some_and(|status| matches!(status, 408 | 409 | 429) || status >= 500),
    }
}

const COUNTS: [&str; 6] = [
    "promptTokenCount",
    "candidatesTokenCount",
    "toolUsePromptTokenCount",
    "totalTokenCount",
    "cachedContentTokenCount",
    "thoughtsTokenCount",
];
const TOKEN_LISTS: [&str; 4] = [
    "promptTokensDetails",
    "cacheTokensDetails",
    "candidatesTokensDetails",
    "toolUsePromptTokensDetails",
];

fn count(value: &Value) -> f64 {
    value.as_f64().unwrap_or(0.0)
}

fn added(before: &Value, after: &Value) -> Value {
    let (Some(first), Some(second)) = (before.as_object(), after.as_object()) else {
        let known = if after.is_null() { before } else { after };
        return known.clone();
    };
    let mut out = first.clone();
    out.extend(
        second
            .iter()
            .map(|(name, value)| (name.clone(), value.clone())),
    );
    for name in COUNTS.iter().chain(&TOKEN_LISTS) {
        if before.get(name).is_none() && after[name].is_null() {
            out.shift_remove(*name);
        }
    }
    for name in COUNTS {
        if !(before[name].is_null() && after[name].is_null()) {
            let total = count(&before[name]) + count(&after[name]);
            out.insert(name.to_owned(), total.into());
        }
    }
    for name in TOKEN_LISTS {
        match (before[name].as_array(), after[name].as_array()) {
            (Some(first), Some(second)) => {
                let mut totals: Vec<(&Value, f64)> = Vec::new();
                for item in first.iter().chain(second) {
                    let (kind, more) = (&item["modality"], count(&item["tokenCount"]));
                    match totals.iter_mut().find(|(known, _)| *known == kind) {
                        Some((_, total)) => *total += more,
                        None => totals.push((kind, more)),
                    }
                }
                let totals = totals.into_iter();
                let totals =
                    totals.map(|(kind, total)| json!({ "modality": kind, "tokenCount": total }));
                out.insert(name.to_owned(), totals.collect());
            }
            (Some(first), None) => drop(out.insert(name.to_owned(), first.clone().into())),
            _ => {}
        }
    }
    out.into()
}

struct Call {
    id: String,
    name: String,
    arguments: Partial,
    metadata: Option<Value>,
}

#[derive(Clone, Copy, PartialEq)]
enum Open {
    Nothing,
    Text(usize),
    Reasoning(usize),
}

pub struct Stream {
    key: &'static str,
    fresh: Fresh,
    reason: Option<String>,
    called: bool,
    calls_at_reason: bool,
    usage: Value,
    earlier: Value,
    first_prompt: Value,
    feedback: Value,
    blocked: bool,
    grounding: Value,
    request_grounding: Value,
    groundings: Vec<Value>,
    context: Value,
    ratings: Value,
    message: Value,
    token: Value,
    next: Option<String>,
    open: Open,
    blocks: usize,
    calls: Vec<Call>,
}

impl Stream {
    pub fn new(cloud: Cloud, ask: &Ask, fresh: Fresh) -> Stream {
        Stream {
            key: cloud.key(ask.model),
            fresh,
            reason: None,
            called: false,
            calls_at_reason: false,
            usage: Value::Null,
            earlier: Value::Null,
            first_prompt: Value::Null,
            feedback: Value::Null,
            blocked: false,
            grounding: Value::Null,
            request_grounding: Value::Null,
            groundings: Vec::new(),
            context: Value::Null,
            ratings: Value::Null,
            message: Value::Null,
            token: Value::Null,
            next: None,
            open: Open::Nothing,
            blocks: 0,
            calls: Vec::new(),
        }
    }

    fn signature(&self, part: &Value) -> Option<Value> {
        let signature = part["thoughtSignature"].as_str();
        let signature = signature.filter(|signature| !signature.is_empty())?;
        Some(json!({ self.key: { "thoughtSignature": signature } }))
    }

    fn close(&mut self, step: &mut Step) -> Result<(), Broken> {
        match std::mem::replace(&mut self.open, Open::Nothing) {
            Open::Nothing => Ok(()),
            Open::Text(id) => step.text_end(&id.to_string(), None),
            Open::Reasoning(id) => step.reasoning_end(&id.to_string(), None),
        }
    }

    fn part(&mut self, part: &Value, step: &mut Step) -> Result<(), Broken> {
        let code = part["executableCode"]["code"].as_str();
        if code.is_some_and(|code| !code.is_empty()) || !part["codeExecutionResult"].is_null() {
            return Ok(());
        }
        let Some(text) = part["text"].as_str() else {
            return match part["inlineData"].is_null() {
                true => Ok(()),
                false => self.close(step),
            };
        };
        let metadata = self.signature(part);
        if text.is_empty() {
            return match self.open {
                Open::Text(id) if metadata.is_some() => step.text(&id.to_string(), "", metadata),
                _ => Ok(()),
            };
        }
        let thought = part["thought"] == true;
        let same = match self.open {
            Open::Nothing => false,
            Open::Text(_) => !thought,
            Open::Reasoning(_) => thought,
        };
        if !same {
            self.close(step)?;
            let id = self.blocks;
            self.blocks += 1;
            if thought {
                self.open = Open::Reasoning(id);
                step.reasoning_start(&id.to_string(), metadata.clone());
            } else {
                self.open = Open::Text(id);
                step.text_start(&id.to_string(), metadata.clone());
            }
        }
        match self.open {
            Open::Reasoning(id) => step.reasoning(&id.to_string(), text, metadata),
            Open::Text(id) => step.text(&id.to_string(), text, metadata),
            Open::Nothing => Ok(()),
        }
    }

    fn feed(&mut self, call: &Value, step: &mut Step) {
        let (Some(pieces), Some(open)) = (call["partialArgs"].as_array(), self.calls.last_mut())
        else {
            return;
        };
        let text = open.arguments.take(pieces);
        if !text.is_empty() {
            step.input(&open.id, &text);
        }
        let more = |value: &Value| value["willContinue"] == true;
        if !more(call) && !pieces.iter().any(more) {
            self.finish_call(step);
        }
    }

    fn finish_call(&mut self, step: &mut Step) {
        if let Some(call) = self.calls.pop() {
            let (whole, rest) = call.arguments.end();
            if !rest.is_empty() {
                step.input(&call.id, &rest);
            }
            step.input_end(&call.id, call.metadata.clone());
            step.call(&call.id, &call.name, &whole, call.metadata);
            self.called = true;
        }
    }

    fn call(&mut self, part: &Value, step: &mut Step) {
        let Some(call) = part.get("functionCall") else {
            return;
        };
        let metadata = self.signature(part);
        let arguments = &call["args"];
        let more = &call["willContinue"];
        let Some(name) = call["name"].as_str() else {
            if !call["partialArgs"].is_null() {
                self.feed(call, step);
            } else if arguments.is_null() && more.is_null() {
                self.finish_call(step);
            }
            return;
        };
        let id = call["id"].as_str().map(str::to_owned);
        let id = id.unwrap_or_else(|| (self.fresh)());
        step.input_start(&id, name, metadata.clone());
        if !call["partialArgs"].is_null() || *more == true {
            self.calls.push(Call {
                id,
                name: name.to_owned(),
                arguments: Partial::new(),
                metadata,
            });
            return self.feed(call, step);
        }
        let text = match arguments {
            Value::Null => "{}".to_owned(),
            Value::String(text) => text.clone(),
            arguments => stringify(arguments),
        };
        if !arguments.is_null() {
            step.input(&id, &text);
        }
        step.input_end(&id, metadata.clone());
        step.call(&id, name, &text, metadata);
        self.called = true;
    }

    fn note(&mut self, candidate: &Value) {
        for (name, kept) in [
            ("groundingMetadata", &mut self.grounding),
            ("groundingMetadata", &mut self.request_grounding),
            ("urlContextMetadata", &mut self.context),
            ("safetyRatings", &mut self.ratings),
            ("finishMessage", &mut self.message),
            ("continuationToken", &mut self.token),
        ] {
            if !candidate[name].is_null() {
                *kept = candidate[name].clone();
            }
        }
        if candidate["finishReason"] == "CONTINUATION" {
            if let Some(token) = candidate["continuationToken"].as_str() {
                self.next = Some(token.to_owned());
            }
        }
    }

    fn metadata(&self, usage: &Value) -> Value {
        let mut out = json!({
            "promptFeedback": self.feedback,
            "groundingMetadata": self.grounding,
            "urlContextMetadata": self.context,
            "safetyRatings": self.ratings,
            "usageMetadata": usage,
            "finishMessage": self.message,
            "serviceTier": usage["serviceTier"],
        });
        if !self.groundings.is_empty() {
            let mut all = self.groundings.clone();
            all.push(self.request_grounding.clone());
            out["groundingMetadataPerRequest"] = all.into();
        }
        let cut = matches!(self.reason.as_deref(), Some("MAX_TOKENS" | "CONTINUATION"));
        if cut && !self.token.is_null() {
            out["continuationToken"] = self.token.clone();
        }
        if !self.first_prompt.is_null() {
            out["initialPromptTokenCount"] = self.first_prompt.clone();
        }
        json!({ self.key: out })
    }
}

fn spent(raw: &Value) -> Usage {
    if raw.is_null() {
        return Usage::default();
    }
    let input = count(&raw["promptTokenCount"]);
    let reasoning = count(&raw["thoughtsTokenCount"]);
    let output = count(&raw["candidatesTokenCount"]) + reasoning;
    Usage {
        input_tokens: Some(input),
        output_tokens: Some(output),
        cache_read_input_tokens: Some(count(&raw["cachedContentTokenCount"])),
        reasoning_tokens: Some(reasoning),
        total_tokens: Some(input + output),
        ..Usage::default()
    }
}

impl Format for Stream {
    fn frame(&mut self, value: Value, step: &mut Step) -> Result<(), Broken> {
        let mut chunk = valid(&value, &CHUNK)?;
        if !chunk["usageMetadata"].is_null() {
            chunk["usageMetadata"] = value["usageMetadata"].clone();
        }
        let candidate = &chunk["candidates"][0];
        self.note(candidate);
        if !chunk["error"].is_null() {
            return Err(failed(&chunk["error"]));
        }
        if !chunk["usageMetadata"].is_null() {
            self.usage = chunk["usageMetadata"].clone();
        }
        if !chunk["promptFeedback"].is_null() && !self.blocked {
            self.feedback = chunk["promptFeedback"].clone();
            let why = self.feedback["blockReason"].as_str().filter(|why| {
                !matches!(
                    *why,
                    "" | "BLOCK_REASON_UNSPECIFIED" | "BLOCKED_REASON_UNSPECIFIED"
                )
            });
            if let Some(why) = why {
                self.blocked = true;
                self.reason = Some(why.to_owned());
            }
        }
        if self.blocked || candidate.is_null() {
            return Ok(());
        }
        let parts = candidate["content"]["parts"].as_array();
        for part in parts.into_iter().flatten() {
            self.part(part, step)?;
        }
        for part in parts.into_iter().flatten() {
            self.call(part, step);
        }
        let Some(reason) = candidate["finishReason"].as_str() else {
            return Ok(());
        };
        if reason == "CONTINUATION" {
            if self.earlier.is_null() {
                self.first_prompt = self.usage["promptTokenCount"].clone();
            }
            self.earlier = added(&self.earlier, &self.usage);
            self.usage = Value::Null;
        }
        self.reason = Some(reason.to_owned());
        self.calls_at_reason = self.called;
        Ok(())
    }

    fn continuation(&mut self) -> Option<String> {
        let token = self.next.take()?;
        self.groundings.push(self.request_grounding.take());
        Some(token)
    }

    fn fails_midway(&self) -> bool {
        true
    }

    fn end(&mut self, step: &mut Step) -> Result<(), Broken> {
        self.close(step)?;
        let usage = added(&self.earlier, &self.usage);
        let reason = match self.reason.as_deref() {
            _ if self.blocked => FinishReason::ContentFilter,
            Some("STOP") if self.calls_at_reason => FinishReason::ToolCalls,
            Some("STOP") => FinishReason::Stop,
            Some("MAX_TOKENS" | "CONTINUATION") => FinishReason::Length,
            Some(
                "IMAGE_SAFETY" | "RECITATION" | "SAFETY" | "BLOCKLIST" | "PROHIBITED_CONTENT"
                | "SPII",
            ) => FinishReason::ContentFilter,
            Some("MALFORMED_FUNCTION_CALL") => FinishReason::Error,
            _ => FinishReason::Unknown,
        };
        let metadata = self.metadata(&usage);
        step.finish(reason, self.reason.as_deref(), spent(&usage), metadata);
        Ok(())
    }
}

#[cfg(test)]
mod tests {
    use super::is_newest;

    #[test]
    fn model_names_decide_the_generation() {
        for id in ["gemini-3-pro", "gemini-flash-latest", "models/Gemini-4-x"] {
            assert!(is_newest(id), "{id}");
        }
        for id in ["gemini-2.5-pro", "gemini-1", "gemini-pro", "gemma-3", "x"] {
            assert!(!is_newest(id), "{id}");
        }
    }
}
