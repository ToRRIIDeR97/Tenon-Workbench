use std::fmt;

#[derive(Clone, Debug, PartialEq, Eq)]
pub enum Failure {
    Plain(String),
    Network(String),
    Unauthorized(String),
    OAuth { code: String, message: String },
    Rpc { code: i64, message: String },
}

impl Failure {
    pub fn plain(message: impl Into<String>) -> Self {
        Self::Plain(message.into())
    }

    pub fn unauthorized() -> Self {
        Self::Unauthorized("Unauthorized".to_owned())
    }

    pub fn closed() -> Self {
        Self::Rpc {
            code: -32000,
            message: "Connection closed".to_owned(),
        }
    }
}

impl fmt::Display for Failure {
    fn fmt(&self, out: &mut fmt::Formatter) -> fmt::Result {
        match self {
            Self::Rpc { code, message } => write!(out, "MCP error {code}: {message}"),
            Self::Plain(message)
            | Self::Network(message)
            | Self::Unauthorized(message)
            | Self::OAuth { message, .. } => out.write_str(message),
        }
    }
}

impl std::error::Error for Failure {}
