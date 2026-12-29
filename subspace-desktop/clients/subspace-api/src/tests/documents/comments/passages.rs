use crate::documents::{DocumentPassage, PassageError};

#[test]
fn passage_prefers_context_then_a_unique_quote_and_returns_source_byte_offsets() {
    let passage = DocumentPassage::new(1, "λ\n🪁", "A ", " word");
    let content = "λ\r\n🪁 first\rA λ\r\n🪁 word";
    let located = passage.locate(content).unwrap();
    assert_eq!(located.start, content.rfind('λ').unwrap());
    assert_eq!(&content[located], "λ\r\n🪁");
    let edited = "B λ\r🪁 word";
    assert_eq!(&edited[passage.locate(edited).unwrap()], "λ\r🪁");
    assert_eq!(passage.locate("λ\n🪁 first\nλ\n🪁 later"), None);
    assert_eq!(passage.locate("The passage was removed."), None);
    assert_eq!(DocumentPassage::new(1, "aa", "", "").locate("aaa"), None);
}

fn select(content: &str, quote: &str) -> Result<DocumentPassage, PassageError> {
    let start = content.find(quote).unwrap();
    DocumentPassage::select(3, content, start..start + quote.len())
}

#[test]
fn selected_text_is_quoted_with_the_text_that_tells_it_apart() {
    let content = format!(
        "{}\r\n🪁 A λ\r\nword 🪁{}",
        "x".repeat(300),
        "y".repeat(300)
    );
    let passage = select(&content, " A λ\r\nword ").unwrap();
    assert_eq!(passage.revision_number, 3);
    assert_eq!(passage.quote, "A λ\nword");
    assert_eq!(passage.before, format!("{}\n🪁 ", "x".repeat(196)));
    assert_eq!(passage.after, format!(" 🪁{}", "y".repeat(197)));
    assert_eq!(&content[passage.locate(&content).unwrap()], "A λ\r\nword");
}

#[test]
fn text_that_cannot_be_quoted_says_why() {
    let twice = select("Check it. Then check it again.", "check it").unwrap();
    assert_eq!(twice.before, "Check it. Then ");
    let same = format!("{0} lane {0} lane {0}", "x".repeat(200));
    assert_eq!(select(&same, "lane").unwrap_err(), PassageError::Repeated);
    let long = "a".repeat(10_001);
    assert_eq!(select(&long, &long).unwrap_err(), PassageError::TooLong);
    assert_eq!(select("a  b", "  ").unwrap_err(), PassageError::Unplaced);
}

#[test]
fn a_quote_reads_without_its_markup() {
    let words = |before, quote, after| DocumentPassage::new(1, quote, before, after).words();
    assert_eq!(
        words("The **safe ", "lane** closes", " at noon."),
        "lane closes"
    );
    assert_eq!(
        words(
            "",
            "# Plan\n\n- See [the `map`](https://x.example)\n- Go",
            " on"
        ),
        "Plan See the map Go"
    );
    assert_eq!(words("", "a \\* b", ""), "a * b");
    assert_eq!(words("Fish &amp; chips for ", "lunch", " today"), "lunch");
    assert_eq!(words("", "***", ""), "***", "it has no words");
}

#[test]
fn the_only_surviving_copy_can_belong_to_another_checklist() {
    let source = "Staging: Run tests before release. Production: Run tests before launch.";
    let selection = select(source, "Run tests").unwrap();
    assert_eq!(
        selection.locate_in_revision(2, "Production: Run tests before launch."),
        None
    );
    assert!(
        selection
            .locate_in_revision(2, "Staging: Run tests before publishing.")
            .is_some()
    );
}
