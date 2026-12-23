use std::sync::LazyLock;

use regex::Regex;
use reqwest::Url;
use serde_json::{Map, Value};

#[derive(Debug)]
pub enum Shape {
    Any,
    Text,
    Flag,
    Number,
    Numeric,
    Whole,
    Fraction,
    Base64,
    Moment,
    Address,
    WebAddress,
    Holder,
    Exactly(&'static str),
    Choice(&'static [&'static str]),
    Map(&'static Shape),
    List(&'static Shape),
    OneOf(&'static [Shape]),
    Fields(&'static [&'static [Field]], Rest),
}

#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum Rest {
    Drop,
    Keep,
}

#[derive(Debug)]
pub struct Field {
    name: &'static str,
    shape: Shape,
    required: bool,
}

const fn need(name: &'static str, shape: Shape) -> Field {
    Field {
        name,
        shape,
        required: true,
    }
}

const fn maybe(name: &'static str, shape: Shape) -> Field {
    Field {
        name,
        shape,
        required: false,
    }
}

static MOMENT: LazyLock<Regex> = LazyLock::new(|| {
    Regex::new(
        r"^(?:(?:\d\d[2468][048]|\d\d[13579][26]|\d\d0[48]|[02468][048]00|[13579][26]00)-02-29|\d{4}-(?:(?:0[13578]|1[02])-(?:0[1-9]|[12]\d|3[01])|(?:0[469]|11)-(?:0[1-9]|[12]\d|30)|02-(?:0[1-9]|1\d|2[0-8])))T(?:[01]\d|2[0-3]):[0-5]\d:[0-5]\d(?:\.\d+)?(?:Z|[+-](?:[01]\d|2[0-3]):[0-5]\d)$",
    )
    .expect("a fixed pattern")
});

fn is_base64(text: &str) -> bool {
    let bytes = text.bytes().filter(|byte| !b" \t\n\r\x0c".contains(byte));
    let bytes: Vec<u8> = bytes.collect();
    let body = if bytes.len().is_multiple_of(4) {
        let body = bytes.strip_suffix(b"=").unwrap_or(&bytes);
        body.strip_suffix(b"=").unwrap_or(body)
    } else {
        &bytes
    };
    let known = |byte: &u8| byte.is_ascii_alphanumeric() || matches!(byte, b'+' | b'/');
    body.len() % 4 != 1 && body.iter().all(known)
}

fn is_whole(value: &Value) -> bool {
    const SAFE: f64 = 9_007_199_254_740_991.0;
    let whole = |number: f64| number.fract() == 0.0 && number.abs() <= SAFE;
    value.as_f64().is_some_and(whole)
}

fn number_of(value: &Value) -> Option<Value> {
    match value {
        Value::Null | Value::Bool(false) => Some(0.into()),
        Value::Bool(true) => Some(1.into()),
        Value::Number(_) => Some(value.clone()),
        Value::String(text) if text.trim().is_empty() => Some(0.into()),
        Value::String(text) => {
            let number = text.trim().parse::<f64>().ok()?;
            Some(serde_json::Number::from_f64(number)?.into())
        }
        _ => None,
    }
}

fn is_web_address(text: &str) -> bool {
    let unsafe_schemes = ["javascript", "data", "vbscript"];
    Url::parse(text).is_ok_and(|url| !unsafe_schemes.contains(&url.scheme()))
}

impl Shape {
    pub fn read(&self, value: &Value) -> Option<Value> {
        let text = |valid: fn(&str) -> bool| value.as_str().is_some_and(valid);
        let fits = match self {
            Self::Any => true,
            Self::Text => value.is_string(),
            Self::Flag => value.is_boolean(),
            Self::Number => value.is_number(),
            Self::Numeric => return number_of(value),
            Self::Whole => is_whole(value),
            Self::Fraction => value.as_f64().is_some_and(|it| (0.0..=1.0).contains(&it)),
            Self::Base64 => text(is_base64),
            Self::Moment => text(|text| MOMENT.is_match(text)),
            Self::Address => text(|text| Url::parse(text).is_ok()),
            Self::WebAddress => text(is_web_address),
            Self::Holder => value.is_object() || value.is_array(),
            Self::Exactly(wanted) => value.as_str() == Some(wanted),
            Self::Choice(wanted) => value.as_str().is_some_and(|text| wanted.contains(&text)),
            Self::Map(shape) => {
                let items = value.as_object()?.iter();
                let items = items.map(|(name, item)| Some((name.clone(), shape.read(item)?)));
                return items.collect::<Option<Map<_, _>>>().map(Value::Object);
            }
            Self::List(shape) => {
                let items = value.as_array()?.iter().map(|item| shape.read(item));
                return items.collect::<Option<Vec<_>>>().map(Value::Array);
            }
            Self::OneOf(shapes) => return shapes.iter().find_map(|shape| shape.read(value)),
            Self::Fields(groups, rest) => return read_fields(groups, *rest, value),
        };
        fits.then(|| value.clone())
    }
}

fn read_fields(groups: &[&[Field]], rest: Rest, value: &Value) -> Option<Value> {
    let source = value.as_object()?;
    let mut read = Map::new();
    for field in groups.iter().copied().flatten() {
        match source.get(field.name) {
            Some(value) => {
                read.insert(field.name.to_owned(), field.shape.read(value)?);
            }
            None if field.required => return None,
            None => {}
        }
    }
    if rest == Rest::Keep {
        for (name, value) in source {
            if !read.contains_key(name) {
                read.insert(name.clone(), value.clone());
            }
        }
    }
    Some(Value::Object(read))
}

const TEXTS: Shape = Shape::List(&Shape::Text);
const OPEN: Shape = Shape::Fields(&[], Rest::Keep);
const HOLDERS: Shape = Shape::Map(&Shape::Holder);
const TOKEN: Shape = Shape::OneOf(&[Shape::Text, Shape::Whole]);

const META: Shape = Shape::Fields(
    &[&[
        maybe("progressToken", TOKEN),
        maybe(
            "io.modelcontextprotocol/related-task",
            Shape::Fields(&[&[need("taskId", Shape::Text)]], Rest::Drop),
        ),
    ]],
    Rest::Keep,
);

const RESULT: &[Field] = &[maybe("_meta", META)];
const PAGE: &[Field] = &[maybe("_meta", META), maybe("nextCursor", Shape::Text)];

pub static PARAMS: Shape = Shape::Fields(&[RESULT], Rest::Keep);
pub static ANSWER: Shape = Shape::Fields(&[RESULT], Rest::Keep);
pub static ID: Shape = TOKEN;

pub static REFUSAL: Shape = Shape::Fields(
    &[&[
        need("code", Shape::Whole),
        need("message", Shape::Text),
        maybe("data", Shape::Any),
    ]],
    Rest::Drop,
);

pub static PROGRESS: Shape = Shape::Fields(
    &[&[
        maybe("_meta", META),
        need("progress", Shape::Number),
        maybe("total", Shape::Number),
        maybe("message", Shape::Text),
        need("progressToken", TOKEN),
    ]],
    Rest::Drop,
);

const LEVEL: Shape = Shape::Choice(&[
    "debug",
    "info",
    "notice",
    "warning",
    "error",
    "critical",
    "alert",
    "emergency",
]);

pub static LOG: Shape = Shape::Fields(
    &[&[
        maybe("_meta", META),
        need("level", LEVEL),
        maybe("logger", Shape::Text),
        maybe("data", Shape::Any),
    ]],
    Rest::Drop,
);

const ICON: Shape = Shape::Fields(
    &[&[
        need("src", Shape::Text),
        maybe("mimeType", Shape::Text),
        maybe("sizes", TEXTS),
        maybe("theme", Shape::Choice(&["light", "dark"])),
    ]],
    Rest::Drop,
);

const NAMED: &[Field] = &[
    need("name", Shape::Text),
    maybe("title", Shape::Text),
    maybe("icons", Shape::List(&ICON)),
];

const CHANGES: Field = maybe("listChanged", Shape::Flag);

const TASKS: Shape = Shape::Fields(
    &[&[
        maybe("list", Shape::Holder),
        maybe("cancel", Shape::Holder),
        maybe(
            "requests",
            Shape::Fields(
                &[&[maybe(
                    "tools",
                    Shape::Fields(&[&[maybe("call", Shape::Holder)]], Rest::Keep),
                )]],
                Rest::Keep,
            ),
        ),
    ]],
    Rest::Keep,
);

const ABILITIES: Shape = Shape::Fields(
    &[&[
        maybe("experimental", HOLDERS),
        maybe("logging", Shape::Holder),
        maybe("completions", Shape::Holder),
        maybe("prompts", Shape::Fields(&[&[CHANGES]], Rest::Drop)),
        maybe(
            "resources",
            Shape::Fields(&[&[maybe("subscribe", Shape::Flag), CHANGES]], Rest::Drop),
        ),
        maybe("tools", Shape::Fields(&[&[CHANGES]], Rest::Drop)),
        maybe("tasks", TASKS),
        maybe("extensions", HOLDERS),
    ]],
    Rest::Drop,
);

pub static INITIALIZE: Shape = Shape::Fields(
    &[
        RESULT,
        &[
            need("protocolVersion", Shape::Text),
            need("capabilities", ABILITIES),
            need(
                "serverInfo",
                Shape::Fields(
                    &[
                        NAMED,
                        &[
                            need("version", Shape::Text),
                            maybe("websiteUrl", Shape::Text),
                            maybe("description", Shape::Text),
                        ],
                    ],
                    Rest::Drop,
                ),
            ),
            maybe("instructions", Shape::Text),
        ],
    ],
    Rest::Keep,
);

pub const OBJECT_SCHEMA: Shape = Shape::Fields(
    &[&[
        need("type", Shape::Exactly("object")),
        maybe("properties", HOLDERS),
        maybe("required", TEXTS),
    ]],
    Rest::Keep,
);

const TOOL_HEAD: &[Field] = &[
    maybe("description", Shape::Text),
    need("inputSchema", OBJECT_SCHEMA),
];

const TOOL_OUTPUT: &[Field] = &[maybe("outputSchema", OBJECT_SCHEMA)];

const TOOL_TAIL: &[Field] = &[
    maybe(
        "annotations",
        Shape::Fields(
            &[&[
                maybe("title", Shape::Text),
                maybe("readOnlyHint", Shape::Flag),
                maybe("destructiveHint", Shape::Flag),
                maybe("idempotentHint", Shape::Flag),
                maybe("openWorldHint", Shape::Flag),
            ]],
            Rest::Drop,
        ),
    ),
    maybe(
        "execution",
        Shape::Fields(
            &[&[maybe(
                "taskSupport",
                Shape::Choice(&["required", "optional", "forbidden"]),
            )]],
            Rest::Drop,
        ),
    ),
    maybe("_meta", OPEN),
];

pub static TOOLS: Shape = Shape::Fields(
    &[
        PAGE,
        &[need(
            "tools",
            Shape::List(&Shape::Fields(
                &[NAMED, TOOL_HEAD, TOOL_OUTPUT, TOOL_TAIL],
                Rest::Drop,
            )),
        )],
    ],
    Rest::Keep,
);

pub static LENIENT_TOOLS: Shape = Shape::Fields(
    &[
        PAGE,
        &[need(
            "tools",
            Shape::List(&Shape::Fields(&[NAMED, TOOL_HEAD, TOOL_TAIL], Rest::Drop)),
        )],
    ],
    Rest::Keep,
);

const NOTES: Shape = Shape::Fields(
    &[&[
        maybe(
            "audience",
            Shape::List(&Shape::Choice(&["user", "assistant"])),
        ),
        maybe("priority", Shape::Fraction),
        maybe("lastModified", Shape::Moment),
    ]],
    Rest::Drop,
);

pub static PROMPTS: Shape = Shape::Fields(
    &[
        PAGE,
        &[need(
            "prompts",
            Shape::List(&Shape::Fields(
                &[
                    NAMED,
                    &[
                        maybe("description", Shape::Text),
                        maybe(
                            "arguments",
                            Shape::List(&Shape::Fields(
                                &[&[
                                    need("name", Shape::Text),
                                    maybe("description", Shape::Text),
                                    maybe("required", Shape::Flag),
                                ]],
                                Rest::Drop,
                            )),
                        ),
                        maybe("_meta", OPEN),
                    ],
                ],
                Rest::Drop,
            )),
        )],
    ],
    Rest::Keep,
);

const RESOURCE: &[Field] = &[
    need("uri", Shape::Text),
    maybe("description", Shape::Text),
    maybe("mimeType", Shape::Text),
    maybe("size", Shape::Number),
    maybe("annotations", NOTES),
    maybe("_meta", OPEN),
];

pub static RESOURCES: Shape = Shape::Fields(
    &[
        PAGE,
        &[need(
            "resources",
            Shape::List(&Shape::Fields(&[NAMED, RESOURCE], Rest::Drop)),
        )],
    ],
    Rest::Keep,
);

pub static TEMPLATES: Shape = Shape::Fields(
    &[
        PAGE,
        &[need(
            "resourceTemplates",
            Shape::List(&Shape::Fields(
                &[
                    NAMED,
                    &[
                        need("uriTemplate", Shape::Text),
                        maybe("description", Shape::Text),
                        maybe("mimeType", Shape::Text),
                        maybe("annotations", NOTES),
                        maybe("_meta", OPEN),
                    ],
                ],
                Rest::Drop,
            )),
        )],
    ],
    Rest::Keep,
);

const CONTENTS_HEAD: &[Field] = &[
    need("uri", Shape::Text),
    maybe("mimeType", Shape::Text),
    maybe("_meta", OPEN),
];

const CONTENTS: Shape = Shape::OneOf(&[
    Shape::Fields(&[CONTENTS_HEAD, &[need("text", Shape::Text)]], Rest::Drop),
    Shape::Fields(&[CONTENTS_HEAD, &[need("blob", Shape::Base64)]], Rest::Drop),
]);

pub static READ_RESOURCE: Shape = Shape::Fields(
    &[RESULT, &[need("contents", Shape::List(&CONTENTS))]],
    Rest::Keep,
);

const EXTRAS: &[Field] = &[maybe("annotations", NOTES), maybe("_meta", OPEN)];

const BLOCK: Shape = Shape::OneOf(&[
    Shape::Fields(
        &[
            &[
                need("type", Shape::Exactly("text")),
                need("text", Shape::Text),
            ],
            EXTRAS,
        ],
        Rest::Drop,
    ),
    Shape::Fields(
        &[
            &[
                need("type", Shape::Exactly("image")),
                need("data", Shape::Base64),
                need("mimeType", Shape::Text),
            ],
            EXTRAS,
        ],
        Rest::Drop,
    ),
    Shape::Fields(
        &[
            &[
                need("type", Shape::Exactly("audio")),
                need("data", Shape::Base64),
                need("mimeType", Shape::Text),
            ],
            EXTRAS,
        ],
        Rest::Drop,
    ),
    Shape::Fields(
        &[
            NAMED,
            RESOURCE,
            &[need("type", Shape::Exactly("resource_link"))],
        ],
        Rest::Drop,
    ),
    Shape::Fields(
        &[
            &[
                need("type", Shape::Exactly("resource")),
                need("resource", CONTENTS),
            ],
            EXTRAS,
        ],
        Rest::Drop,
    ),
]);

pub static PROMPT: Shape = Shape::Fields(
    &[
        RESULT,
        &[
            maybe("description", Shape::Text),
            need(
                "messages",
                Shape::List(&Shape::Fields(
                    &[&[
                        need("role", Shape::Choice(&["user", "assistant"])),
                        need("content", BLOCK),
                    ]],
                    Rest::Drop,
                )),
            ),
        ],
    ],
    Rest::Keep,
);

pub static TOOL_RESULT: Shape = Shape::Fields(
    &[
        RESULT,
        &[
            need("content", Shape::List(&BLOCK)),
            maybe("structuredContent", OPEN),
            maybe("isError", Shape::Flag),
        ],
    ],
    Rest::Keep,
);

pub static PROTECTED_RESOURCE: Shape = Shape::Fields(
    &[&[
        need("resource", Shape::Address),
        maybe("authorization_servers", Shape::List(&Shape::WebAddress)),
        maybe("jwks_uri", Shape::Address),
        maybe("scopes_supported", TEXTS),
        maybe("bearer_methods_supported", TEXTS),
        maybe("resource_signing_alg_values_supported", TEXTS),
        maybe("resource_name", Shape::Text),
        maybe("resource_documentation", Shape::Text),
        maybe("resource_policy_uri", Shape::Address),
        maybe("resource_tos_uri", Shape::Address),
        maybe("tls_client_certificate_bound_access_tokens", Shape::Flag),
        maybe("authorization_details_types_supported", TEXTS),
        maybe("dpop_signing_alg_values_supported", TEXTS),
        maybe("dpop_bound_access_tokens_required", Shape::Flag),
    ]],
    Rest::Keep,
);

const SIGN_IN_SERVER: &[Field] = &[
    need("issuer", Shape::Text),
    need("authorization_endpoint", Shape::WebAddress),
    need("token_endpoint", Shape::WebAddress),
    maybe("registration_endpoint", Shape::WebAddress),
    maybe("scopes_supported", TEXTS),
    need("response_types_supported", TEXTS),
    maybe("response_modes_supported", TEXTS),
    maybe("grant_types_supported", TEXTS),
    maybe("token_endpoint_auth_methods_supported", TEXTS),
    maybe("token_endpoint_auth_signing_alg_values_supported", TEXTS),
    maybe("code_challenge_methods_supported", TEXTS),
    maybe("client_id_metadata_document_supported", Shape::Flag),
];

pub static OAUTH_SERVER: Shape = Shape::Fields(
    &[
        SIGN_IN_SERVER,
        &[
            maybe("service_documentation", Shape::WebAddress),
            maybe("revocation_endpoint", Shape::WebAddress),
            maybe("revocation_endpoint_auth_methods_supported", TEXTS),
            maybe(
                "revocation_endpoint_auth_signing_alg_values_supported",
                TEXTS,
            ),
            maybe("introspection_endpoint", Shape::Text),
            maybe("introspection_endpoint_auth_methods_supported", TEXTS),
            maybe(
                "introspection_endpoint_auth_signing_alg_values_supported",
                TEXTS,
            ),
        ],
    ],
    Rest::Drop,
);

pub static OPENID_SERVER: Shape = Shape::Fields(
    &[
        SIGN_IN_SERVER,
        &[
            maybe("userinfo_endpoint", Shape::WebAddress),
            need("jwks_uri", Shape::WebAddress),
            maybe("acr_values_supported", TEXTS),
            need("subject_types_supported", TEXTS),
            need("id_token_signing_alg_values_supported", TEXTS),
            maybe("id_token_encryption_alg_values_supported", TEXTS),
            maybe("id_token_encryption_enc_values_supported", TEXTS),
            maybe("userinfo_signing_alg_values_supported", TEXTS),
            maybe("userinfo_encryption_alg_values_supported", TEXTS),
            maybe("userinfo_encryption_enc_values_supported", TEXTS),
            maybe("request_object_signing_alg_values_supported", TEXTS),
            maybe("request_object_encryption_alg_values_supported", TEXTS),
            maybe("request_object_encryption_enc_values_supported", TEXTS),
            maybe("display_values_supported", TEXTS),
            maybe("claim_types_supported", TEXTS),
            maybe("claims_supported", TEXTS),
            maybe("service_documentation", Shape::Text),
            maybe("claims_locales_supported", TEXTS),
            maybe("ui_locales_supported", TEXTS),
            maybe("claims_parameter_supported", Shape::Flag),
            maybe("request_parameter_supported", Shape::Flag),
            maybe("request_uri_parameter_supported", Shape::Flag),
            maybe("require_request_uri_registration", Shape::Flag),
            maybe("op_policy_uri", Shape::WebAddress),
            maybe("op_tos_uri", Shape::WebAddress),
        ],
    ],
    Rest::Drop,
);

pub static GRANTED: Shape = Shape::Fields(
    &[&[
        need("access_token", Shape::Text),
        maybe("id_token", Shape::Text),
        need("token_type", Shape::Text),
        maybe("expires_in", Shape::Numeric),
        maybe("scope", Shape::Text),
        maybe("refresh_token", Shape::Text),
    ]],
    Rest::Drop,
);

const OPTIONAL_ADDRESS: Shape = Shape::OneOf(&[Shape::WebAddress, Shape::Exactly("")]);

pub static REGISTERED: Shape = Shape::Fields(
    &[&[
        need("redirect_uris", Shape::List(&Shape::WebAddress)),
        maybe("token_endpoint_auth_method", Shape::Text),
        maybe("grant_types", TEXTS),
        maybe("response_types", TEXTS),
        maybe("client_name", Shape::Text),
        maybe("client_uri", Shape::WebAddress),
        maybe("logo_uri", OPTIONAL_ADDRESS),
        maybe("scope", Shape::Text),
        maybe("contacts", TEXTS),
        maybe("tos_uri", OPTIONAL_ADDRESS),
        maybe("policy_uri", Shape::Text),
        maybe("jwks_uri", Shape::WebAddress),
        maybe("jwks", Shape::Any),
        maybe("software_id", Shape::Text),
        maybe("software_version", Shape::Text),
        maybe("software_statement", Shape::Text),
        need("client_id", Shape::Text),
        maybe("client_secret", Shape::Text),
        maybe("client_id_issued_at", Shape::Number),
        maybe("client_secret_expires_at", Shape::Number),
    ]],
    Rest::Drop,
);

pub static SIGN_IN_ERROR: Shape = Shape::Fields(
    &[&[
        need("error", Shape::Text),
        maybe("error_description", Shape::Text),
        maybe("error_uri", Shape::Text),
    ]],
    Rest::Drop,
);

pub static STORED: Shape = Shape::Map(&Shape::Fields(
    &[&[
        maybe(
            "tokens",
            Shape::Fields(
                &[&[
                    need("accessToken", Shape::Text),
                    maybe("refreshToken", Shape::Text),
                    maybe("expiresAt", Shape::Number),
                    maybe("scope", Shape::Text),
                    maybe("issuer", Shape::Text),
                ]],
                Rest::Drop,
            ),
        ),
        maybe(
            "clientInfo",
            Shape::Fields(
                &[&[
                    need("clientId", Shape::Text),
                    maybe("clientSecret", Shape::Text),
                    maybe("clientIdIssuedAt", Shape::Number),
                    maybe("clientSecretExpiresAt", Shape::Number),
                    maybe("issuer", Shape::Text),
                ]],
                Rest::Drop,
            ),
        ),
        maybe("codeVerifier", Shape::Text),
        maybe("oauthState", Shape::Text),
        maybe("serverUrl", Shape::Text),
    ]],
    Rest::Drop,
));
