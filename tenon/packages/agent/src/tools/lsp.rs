use serde_json::{json, Value};

use super::args::{count, decode, maybe, need, text, Field, Kind};
use super::paths::{from_directory, Folder};
use super::{allow_outside, ask_any, failed, Host, Output, Result};
use crate::lsp::{url_of, Position, Servers, Toolbox, Wait};

const OPERATIONS: &[&str] = &[
    "goToDefinition",
    "findReferences",
    "hover",
    "documentSymbol",
    "workspaceSymbol",
    "goToImplementation",
    "prepareCallHierarchy",
    "incomingCalls",
    "outgoingCalls",
];
const FIELDS: &[Field] = &[
    need("operation", Kind::Choice(OPERATIONS)),
    need("filePath", Kind::Text),
    need("line", Kind::AtLeast(1)),
    need("character", Kind::AtLeast(1)),
    maybe("query", Kind::Text),
];

pub async fn run<H: Host, T: Toolbox>(
    host: &H,
    servers: &Servers<T>,
    folder: Folder<'_>,
    args: Value,
) -> Result<Output> {
    let args = decode("lsp", args, FIELDS)?;
    let operation = text(&args, "operation");
    let file = from_directory(folder.directory, text(&args, "filePath"));
    let (line, character) = (&args["line"], &args["character"]);
    allow_outside(host, &folder, &file, false).await?;
    let title = folder.title(&file);
    let (metadata, title) = match operation {
        "workspaceSymbol" => (json!({ "operation": operation }), operation.to_owned()),
        "documentSymbol" => (
            json!({ "operation": operation, "filePath": file }),
            format!("{operation} {title}"),
        ),
        _ => (
            json!({ "operation": operation, "filePath": file, "line": line, "character": character }),
            format!("{operation} {title}:{line}:{character}"),
        ),
    };
    ask_any(host, "lsp", "*", metadata).await?;
    if !std::path::Path::new(&file).exists() {
        return failed(format!("File not found: {file}"));
    }
    if !servers.handles(&file) {
        return failed("No LSP server available for this file type.");
    }
    servers.touch(&file, Some(Wait::Document)).await;
    let before = |name| count(&args, name).unwrap_or(1) as u64 - 1;
    let position = Position {
        file: &file,
        line: before("line"),
        character: before("character"),
    };
    let result = match operation {
        "goToDefinition" => servers.find("textDocument/definition", position).await,
        "findReferences" => servers.references(position).await,
        "hover" => servers.hover(position).await,
        "documentSymbol" => servers.document_symbols(&url_of(&file)).await,
        "workspaceSymbol" => servers.workspace_symbols(text(&args, "query")).await,
        "goToImplementation" => servers.find("textDocument/implementation", position).await,
        "prepareCallHierarchy" => {
            let method = "textDocument/prepareCallHierarchy";
            servers.find(method, position).await
        }
        "incomingCalls" => servers.calls("callHierarchy/incomingCalls", position).await,
        _ => servers.calls("callHierarchy/outgoingCalls", position).await,
    };
    let output = if result.is_empty() {
        format!("No results found for {operation}")
    } else {
        serde_json::to_string_pretty(&result).unwrap_or_default()
    };
    Ok(Output {
        title,
        output,
        metadata: json!({ "result": result }),
        attachments: Vec::new(),
    })
}
