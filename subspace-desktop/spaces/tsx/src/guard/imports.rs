//! A draft's imports: every `import`, `export … from` and `require` names
//! nsh's own modules or a file inside the draft.

mod specifier;

use gpui_kit::component::highlighter::LanguageRegistry;
use tree_sitter::{Node, Parser, Tree};

use crate::drafts::RelPath;

/// Checks module references in the syntax tree, not words in strings,
/// comments or JSX text. General syntax errors belong to the compiler.
pub(crate) fn check_imports(path: &RelPath, text: &str) -> Result<(), String> {
    let tree = parse_source(path, text)?;
    let mut nodes = vec![tree.root_node()];
    while let Some(node) = nodes.pop() {
        check_module_node(path, text, node)?;
        let mut cursor = node.walk();
        nodes.extend(node.named_children(&mut cursor));
    }
    Ok(())
}

fn parse_source(path: &RelPath, text: &str) -> Result<Tree, String> {
    let name = path.to_string().to_ascii_lowercase();
    let language = match name.rsplit_once('.').map(|(_, extension)| extension) {
        Some("ts" | "mts" | "cts") => "typescript",
        _ => "tsx",
    };
    let error = || format!("{path}: source syntax cannot be checked before it runs.");
    let language = LanguageRegistry::singleton()
        .language(language)
        .and_then(|config| config.language)
        .ok_or_else(error)?;
    let mut parser = Parser::new();
    parser.set_language(&language).map_err(|_| error())?;
    parser.parse(text, None).ok_or_else(error)
}

fn check_module_node(path: &RelPath, text: &str, node: Node<'_>) -> Result<(), String> {
    match node.kind() {
        "import_statement" | "export_statement" | "import_require_clause" => {
            if let Some(source) = node.child_by_field_name("source") {
                check_module_string(path, text, source, "from")?;
            }
        }
        "call_expression" => check_module_call(path, text, node)?,
        "ERROR" => {
            if let Some(keyword) = recovered_module_keyword(text, node) {
                return Err(unchecked(path, keyword));
            }
        }
        // Other syntax has no module source of its own; its children are checked.
        _ => {}
    }
    Ok(())
}

fn recovered_module_keyword(text: &str, node: Node<'_>) -> Option<&'static str> {
    let mut cursor = node.walk();
    node.children(&mut cursor)
        .find_map(|child| match child.kind() {
            "import" => Some("import"),
            "from" => Some("from"),
            "identifier"
                if text.get(child.byte_range()) == Some("require")
                    && child.next_sibling().is_some_and(|next| next.kind() == "(") =>
            {
                Some("require")
            }
            _ => None,
        })
}

fn check_module_call(path: &RelPath, text: &str, node: Node<'_>) -> Result<(), String> {
    let Some(function) = node.child_by_field_name("function") else {
        return Ok(());
    };
    let keyword = match (function.kind(), &text[function.byte_range()]) {
        ("import", _) => "import",
        ("identifier", "require") => "require",
        // Member calls and ordinary functions do not name modules.
        _ => return Ok(()),
    };
    let arguments = node
        .child_by_field_name("arguments")
        .ok_or_else(|| unchecked(path, keyword))?;
    let mut cursor = arguments.walk();
    let mut arguments = arguments
        .named_children(&mut cursor)
        .filter(|node| node.kind() != "comment");
    let argument = arguments.next().ok_or_else(|| unchecked(path, keyword))?;
    if arguments.next().is_some() {
        return Err(unchecked(path, keyword));
    }
    check_module_string(path, text, argument, keyword)
}

fn check_module_string(
    path: &RelPath,
    text: &str,
    node: Node<'_>,
    keyword: &str,
) -> Result<(), String> {
    if node.kind() != "string" || node.has_error() {
        return Err(unchecked(path, keyword));
    }
    let specifier =
        specifier::unquote(&text[node.byte_range()]).ok_or_else(|| unchecked(path, keyword))?;
    specifier::check(path, specifier)
}

fn unchecked(path: &RelPath, keyword: &str) -> String {
    format!(
        "{path}: every `{keyword}` in a draft names its module as a string, such as {keyword}{} \"./src/view\", so the draft can be checked before it runs.",
        if keyword == "from" { " " } else { "(" }
    )
}
