//! What is in a list or a quote, or comes after one.

use super::{Changes, check, notes};

#[test]
fn what_has_to_stay_whole_does_so_where_it_is() {
    check(&[
        (
            "code in a quote",
            "> ```\n> make old\n> ```\n> after",
            "> ```\n> make new\n> ```\n> after",
            "> ````diff\n>  ```\n> -make old\n> +make new\n>  ```\n> ````\n> after",
        ),
        (
            "code that opens a list item",
            "- ```\n  make old\n  ```\n- two",
            "- ```\n  make new\n  ```\n- two",
            "- ````diff\n   ```\n  -make old\n  +make new\n   ```\n  ````\n- two",
        ),
        (
            "code in a list item, and what comes after it there",
            "1. one\n\n    ```\n    make all\n    make old\n    ```\n\n    Then look twice.",
            "1. one\n\n    ```\n    make all\n    make new\n    ```\n\n    Then look once.",
            "1. one\n\n    ````diff\n     ```\n     make all\n    -make old\n    +make new\n     ```\n    ````\n\n    Then look [-twice-] {+once+}.",
        ),
        (
            "indented code in a list item",
            "- one\n\n      make old",
            "- one\n\n      make new",
            "- one\n\n  ```diff\n  -    make old\n  +    make new\n  ```",
        ),
        (
            "code indented with a tab",
            "Text\n\n\tmake old",
            "Text\n\n\tmake new",
            "Text\n\n```diff\n-\tmake old\n+\tmake new\n```",
        ),
        (
            "a formula",
            "$$\na = old\n\nb\n$$",
            "$$\na = new\n\nb\n$$",
            "```diff\n $$\n-a = old\n+a = new\n \n b\n $$\n```",
        ),
        (
            "code in an item that has another number now",
            "1. ```\n   make\n   ```",
            "1. first\n2. ```\n   make\n   ```",
            "1. {+first+}\n2. ```\n   make\n   ```",
        ),
    ]);
}

#[test]
fn a_block_reads_as_its_document_has_it() {
    check(&[
        (
            "a line that starts with a year is no list",
            "The plan holds until\n2026. Then it ends.",
            "The plan holds until\n2026. Then it stops.",
            "The plan holds until\n2026. Then it [-ends-] {+stops+}.",
        ),
        (
            "a quote of two paragraphs",
            "> one\n>\n> two",
            "> one\n>\n> 2",
            "> one\n>\n> [-two-] {+2+}",
        ),
        (
            "a quote with its lines broken elsewhere",
            "> one two\n> three four",
            "> one\n> two three 4",
            "> one\n> two three [-four-] {+4+}",
        ),
        (
            "an item with its text on the next line",
            "-\n  one two three",
            "-\n  one 2 three",
            "-\n  one [-two-] {+2+} three",
        ),
    ]);
}

#[test]
fn what_was_in_a_list_reads_the_same_after_a_text_outside_it() {
    check(&[
        (
            "an indent that would make code of a paragraph",
            "10. one\n\nQuite another text.\n\nMore of it.",
            "10. one\n\n    two",
            "10. one\n\n[-Quite another text.-]\n\n[-More of it.-]\n\n{+two+}",
        ),
        (
            "an item that would run on from the line before",
            "4. one\n\nQuite another text.\n\nMore of it.",
            "4. one\n\n   two\n5. three",
            "4. one\n\n[-Quite another text.-]\n\n[-More of it.-]\n\n   {+two+}\n\n5. {+three+}",
        ),
        (
            "an indented paragraph after a heading",
            "1. Pack\n\n## Return",
            "1. Pack\n\n    Lock the door.",
            "1. Pack\n\n## [-Return-]\n\n{+Lock the door.+}",
        ),
        (
            "an indented paragraph after a quote",
            "1. Pack\n\n> Return",
            "1. Pack\n\n    Lock the door.",
            "1. Pack\n\n> [-Return-]\n\n{+Lock the door.+}",
        ),
    ]);
}

#[test]
fn a_list_item_that_moves_a_level_is_taken_out_and_put_in() {
    check(&[
        (
            "out",
            "- Prepare\n  - Verify",
            "- Prepare\n- Verify",
            "- Prepare\n  - [-Verify-]\n- {+Verify+}",
        ),
        (
            "in",
            "- Prepare\n- Verify",
            "- Prepare\n  - Verify",
            "- Prepare\n  - {+Verify+}\n- [-Verify-]",
        ),
        (
            "a paragraph out of its item",
            "- Prepare\n\n  Verify",
            "- Prepare\n\n Verify",
            "- Prepare\n\n  [-Verify-]\n\n {+Verify+}",
        ),
    ]);
    let [old, new] = ["1. Prepare\n2. Verify", "2. Prepare\n3. Verify"].map(notes);
    assert!(!Changes::between(old, new).any, "a new number is no change");
}
