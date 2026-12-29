use std::time::Duration;

use super::{Changes, Version};

mod nesting;

fn notes(content: &str) -> Version<'_> {
    Version {
        title: "Notes",
        content,
    }
}

/// The merged text without its title: `[-only old-]` and `{+only new+}`.
fn merged(old: &str, new: &str) -> String {
    read(&Changes::between(notes(old), notes(new)))
}

fn read(changes: &Changes) -> String {
    let text = changes.markdown(["", ""]);
    let text = text.strip_prefix("# Notes").unwrap_or(&text).trim_start();
    text.replace("<del><mark color=\"\">", "[-")
        .replace("</mark></del>", "-]")
        .replace("<ins><mark color=\"\">", "{+")
        .replace("</mark></ins>", "+}")
}

/// What changed, the two texts, and what they read as merged.
type Case = (&'static str, &'static str, &'static str, &'static str);

fn check(cases: &[Case]) {
    for (what, old, new, expected) in cases {
        assert_eq!(merged(old, new), *expected, "{what}");
    }
}

#[test]
fn each_change_in_a_text_is_marked_where_it_is() {
    check(&[
        (
            "a word",
            "One two three.",
            "One 2 three.",
            "One [-two-] {+2+} three.",
        ),
        (
            "an added word",
            "One three.",
            "One two three.",
            "One {+two +}three.",
        ),
        (
            "a sentence written again",
            "Keep the lamp on. Then sail north past the light.",
            "Keep the lamp on. Turn south before the reef.",
            "Keep the lamp on. [-Then sail north past the light-] {+Turn south before the reef+}.",
        ),
        (
            "a paragraph written again",
            "Alpha beta gamma.",
            "Quite another text",
            "[-Alpha beta gamma.-] {+Quite another text+}",
        ),
        (
            "a new paragraph",
            "One.\n\nThree.",
            "One.\n\nTwo.\n\nThree.",
            "One.\n\n{+Two.+}\n\nThree.",
        ),
        (
            "lines broken elsewhere",
            "one two\nthree",
            "one\ntwo three",
            "one\ntwo three",
        ),
    ]);
}

#[test]
fn a_change_keeps_the_marker_of_its_block() {
    check(&[
        (
            "a removed list item",
            "- one\n- two\n- three",
            "- one\n- three",
            "- one\n- [-two-]\n- three",
        ),
        (
            "a new first item, which renumbers the rest",
            "1. one\n2. two",
            "1. zero\n2. one\n3. two",
            "1. {+zero+}\n2. one\n3. two",
        ),
        (
            "a checked box",
            "- [ ] Pack the charts",
            "- [x] Pack the charts",
            "- [ ] [-Pack the charts-]\n\n- [x] {+Pack the charts+}",
        ),
        (
            "another heading level",
            "## Route\n\nText",
            "### Route\n\nText",
            "## [-Route-]\n\n### {+Route+}\n\nText",
        ),
        (
            "a changed quote",
            "> one two three\n> four five six",
            "> one two three\n> four five seven",
            "> one two three\n> four five [-six-] {+seven+}",
        ),
    ]);
}

#[test]
fn marks_never_split_inline_markup() {
    for (old, new, expected) in [
        (
            "Run `make old` twice a day.",
            "Run `make new` twice a day.",
            "Run [-`make old`-] {+`make new`+} twice a day.",
        ),
        (
            "See [the old plan](https://example.com/a) for the route north.",
            "See [the new plan](https://example.com/a) for the route north.",
            "See [-[the old plan](https://example.com/a)-] {+[the new plan](https://example.com/a)+} for the route north.",
        ),
        (
            "This is **very old** and stays here.",
            "This is **very new** and stays here.",
            "This is [-**very old**-] {+**very new**+} and stays here.",
        ),
        (
            "Two * three and a \\* star stay plain.",
            "Two * four and a \\* star stay plain.",
            "Two * [-three-] {+four+} and a \\* star stay plain.",
        ),
    ] {
        assert_eq!(merged(old, new), expected);
    }
}

#[test]
fn code_and_tables_show_their_changed_lines() {
    assert_eq!(
        merged("```sh\nmake a\nmake b\n```", "```sh\nmake a\nmake c\n```"),
        "````diff\n ```sh\n make a\n-make b\n+make c\n ```\n````"
    );
    assert_eq!(
        merged(
            "Text\n\n| a |\n| --- |\n| 1 |\n\nEnd",
            "Text\n\n| a |\n| --- |\n| 2 |\n\nEnd"
        ),
        "Text\n\n```diff\n | a |\n | --- |\n-| 1 |\n+| 2 |\n```\n\nEnd"
    );
}

#[test]
fn the_same_text_has_no_changes_and_reads_as_it_was() {
    let text = "Title\n===\n\nIntro:\n- a\n  more\n- b\n\n    code\n\n<div>\nraw\n</div>\n\n---\n[a]: https://example.com\n\n~~~\nx\n\ny\n~~~\nafter";
    let shown = merged(text, text);
    assert!(!shown.contains("[-") && !shown.contains("{+"));
    let squeezed = |text: &str| text.replace("\n\n", "\n");
    assert_eq!(squeezed(&shown), squeezed(text));
    assert!(!Changes::between(notes(text), notes(text)).any);
}

#[test]
fn a_changed_title_or_code_counts_as_a_change() {
    let version = |title| Version {
        title,
        content: "Text",
    };
    let changes = Changes::between(version("Notes_1"), version("Logs"));
    assert!(changes.any);
    assert_eq!(
        changes.markdown(["#a", "#b"]),
        "# <del><mark color=\"#a\">Notes\\_1</mark></del> <ins><mark color=\"#b\">Logs</mark></ins>\n\nText"
    );
    assert!(Changes::between(notes("```\na\n```"), notes("```\nb\n```")).any);
}

#[test]
fn a_mark_in_the_text_itself_stays() {
    check(&[
        (
            "a quote mark in quoted code",
            "> ```\n>echo ready\n> ```",
            "> ```\n>> echo ready\n> ```",
            "> ````diff\n>  ```\n> -echo ready\n> +> echo ready\n>  ```\n> ````",
        ),
        (
            "a backslash at the end",
            "C:\\",
            "Quite another text",
            "[-C:\\\\-] {+Quite another text+}",
        ),
        (
            "an escaped backslash at the end",
            "C:\\\\",
            "Quite another text",
            "[-C:\\\\-] {+Quite another text+}",
        ),
    ]);
}

#[test]
fn a_lone_mark_finds_no_other_in_the_other_version() {
    check(&[
        (
            "a backtick",
            "Press ` twice, then look at it.",
            "Press it twice, then look at `.",
            "Press [-\\`-]{+it+} twice, then look at [-it-]{+\\`+}.",
        ),
        (
            "a dollar sign",
            "It costs $5 and that is all.",
            "It costs 5 and that is $ all.",
            "It costs [-\\$-]5 and that is {+\\$ +}all.",
        ),
    ]);
}

/// The parser fails on some lists with code in them, and so does the rich text.
#[test]
fn a_text_that_does_not_parse_is_compared_line_by_line() {
    assert_eq!(
        merged("1. ```\n- old", "1. ```\n- new"),
        "````diff\n 1. ```\n-- old\n+- new\n````"
    );
}

#[test]
fn without_time_left_a_change_shows_as_removed_and_added() {
    let [old, new] = ["One two.\n\nThree four.", "One 2.\n\nThree 4."].map(notes);
    let changes = Changes::within(Duration::ZERO, old, new);
    assert_eq!(
        read(&changes),
        "[-One two.-]\n\n[-Three four.-]\n\n{+One 2.+}\n\n{+Three 4.+}"
    );
}
