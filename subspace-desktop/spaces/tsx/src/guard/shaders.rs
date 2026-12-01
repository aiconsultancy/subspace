//! A draft's WGSL shaders: none may loop.

use std::iter::Peekable;
use std::str::Chars;

use crate::drafts::RelPath;

/// Refuses a draft's WGSL shader that loops: a loop that never ends would
/// stall the GPU for the whole app. A shader is a string or template
/// literal with `fn shade(`. It is compiled as nsh compiles it, and the
/// naga module of the result must have no `Loop` statement, which is what
/// WGSL's `loop`, `while` and `for` all become. nsh compiles shaders inside
/// its engine and offers a native host no hook before the first draw, so
/// the check runs here, before the build.
pub(crate) fn check_shaders(path: &RelPath, text: &str) -> Result<(), String> {
    let code = strip_comments(text);
    for source in literals(&code).filter(|body| body.contains("fn shade(")) {
        let shader = nsh_core::shader::Shader::compile(source).map_err(|error| {
            format!(
                "{path}: a draft's shader must be one plain string that compiles, so it can be checked before it runs: {error}"
            )
        })?;
        let module = naga::front::wgsl::parse_str(shader.wgsl())
            .map_err(|error| format!("{path}: the shader cannot be checked: {error}"))?;
        if module_loops(&module) {
            return Err(format!(
                "{path}: a draft's shader cannot loop (loop, while or for). A loop that does not end stops the GPU for the whole app; unroll it."
            ));
        }
    }
    Ok(())
}

/// Whether any function of `module` has a loop.
fn module_loops(module: &naga::Module) -> bool {
    module
        .functions
        .iter()
        .map(|(_, function)| function)
        .chain(module.entry_points.iter().map(|entry| &entry.function))
        .any(|function| block_loops(&function.body))
}

fn block_loops(block: &naga::Block) -> bool {
    block.iter().any(|statement| match statement {
        naga::Statement::Loop { .. } => true,
        naga::Statement::Block(inner) => block_loops(inner),
        naga::Statement::If { accept, reject, .. } => block_loops(accept) || block_loops(reject),
        naga::Statement::Switch { cases, .. } => cases.iter().any(|case| block_loops(&case.body)),
        _ => false,
    })
}

/// The body of each string or template literal in `text`, roughly: a quote
/// to the next matching quote that is not escaped.
fn literals(text: &str) -> impl Iterator<Item = &str> {
    let mut out = Vec::new();
    let mut chars = text.char_indices();
    while let Some((start, quote)) = chars.next() {
        if !matches!(quote, '"' | '\'' | '`') {
            continue;
        }
        let mut escaped = false;
        for (at, c) in chars.by_ref() {
            match c {
                _ if escaped => escaped = false,
                '\\' => escaped = true,
                c if c == quote => {
                    out.push(&text[start + 1..at]);
                    break;
                }
                _ => {}
            }
        }
    }
    out.into_iter()
}

/// `text` with its `//` and `/* */` comments as spaces, keeping line
/// breaks. Strings and template literals are kept as they are.
fn strip_comments(text: &str) -> String {
    let mut out = String::with_capacity(text.len());
    let mut chars = text.chars().peekable();
    while let Some(c) = chars.next() {
        match (c, chars.peek()) {
            ('/', Some('/')) => skip_line_comment(&mut chars, &mut out),
            ('/', Some('*')) => skip_block_comment(&mut chars, &mut out),
            ('"' | '\'' | '`', _) => copy_string(c, &mut chars, &mut out),
            _ => out.push(c),
        }
    }
    out
}

/// Skips a `//` comment up to its line break, which it keeps.
fn skip_line_comment(chars: &mut Peekable<Chars<'_>>, out: &mut String) {
    for next in chars.by_ref() {
        if next == '\n' {
            out.push('\n');
            break;
        }
    }
}

/// Skips a `/* */` comment, leaving one space and its line breaks.
fn skip_block_comment(chars: &mut Peekable<Chars<'_>>, out: &mut String) {
    chars.next();
    out.push(' ');
    let mut star = false;
    for next in chars.by_ref() {
        if next == '\n' {
            out.push('\n');
        }
        if star && next == '/' {
            break;
        }
        star = next == '*';
    }
}

/// Copies a string or template literal that opens with `open`, up to and
/// including its closing quote, as it is.
fn copy_string(open: char, chars: &mut Peekable<Chars<'_>>, out: &mut String) {
    out.push(open);
    let mut escaped = false;
    for c in chars.by_ref() {
        out.push(c);
        match c {
            _ if escaped => escaped = false,
            '\\' => escaped = true,
            c if c == open => return,
            _ => {}
        }
    }
}
