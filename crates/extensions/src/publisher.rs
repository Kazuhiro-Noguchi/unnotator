//! 発行元の正規化と既知の判定（research R4・data-model の `knownPublishers`）。
//!
//! 比較は、前後の空白を除き、NFC にして、大文字小文字を区別する完全一致。
//! 見た目が似た別の文字列（紛らわしい文字）は、別の発行元として扱う。
//! 書かれていない発行元（無い・空）は記録せず、毎回未知。

/// 発行元の長さの上限（文字数）。
pub const MAX_PUBLISHER_CHARS: usize = 64;

/// 発行元を比較・記録できる形にする。書かれていない・空・長すぎるときは `None`（記録できない）。
pub fn normalize_publisher(raw: Option<&str>) -> Option<String> {
    let text = unnotator_core::text::normalize_nfc(raw?.trim());
    let len = text.chars().count();
    (1..=MAX_PUBLISHER_CHARS).contains(&len).then_some(text)
}

/// 既知の発行元か（`known` は `ExtensionsState::known_publishers()`）。
pub fn is_known_publisher(known: &[String], raw: Option<&str>) -> bool {
    normalize_publisher(raw).is_some_and(|publisher| known.contains(&publisher))
}

#[cfg(test)]
mod tests {
    use super::*;

    fn known(list: &[&str]) -> Vec<String> {
        list.iter().map(|s| (*s).to_owned()).collect()
    }

    #[test]
    fn trims_surrounding_whitespace() {
        assert_eq!(
            normalize_publisher(Some("  Acme \t\n")).as_deref(),
            Some("Acme")
        );
        assert_eq!(
            normalize_publisher(Some("\u{3000}Acme\u{3000}")).as_deref(),
            Some("Acme")
        );
        assert_eq!(normalize_publisher(Some("A  B")).as_deref(), Some("A  B"));
    }

    #[test]
    fn applies_nfc() {
        let composed = "Caf\u{e9}";
        let decomposed = "Cafe\u{301}";
        assert_eq!(
            normalize_publisher(Some(decomposed)).as_deref(),
            Some(composed)
        );
        assert!(is_known_publisher(&known(&[composed]), Some(decomposed)));
    }

    #[test]
    fn comparison_is_case_sensitive_and_exact() {
        let list = known(&["Acme"]);
        assert!(is_known_publisher(&list, Some("Acme")));
        assert!(is_known_publisher(&list, Some("  Acme  ")));
        assert!(!is_known_publisher(&list, Some("acme")));
        assert!(!is_known_publisher(&list, Some("Acme Inc")));
        assert!(!is_known_publisher(&list, Some("Acm")));
    }

    #[test]
    fn lookalike_strings_are_different_publishers() {
        let list = known(&["Acme"]);
        // キリル文字の А・с・е、全角、ゼロ幅文字。
        assert!(!is_known_publisher(&list, Some("\u{410}cme")));
        assert!(!is_known_publisher(&list, Some("A\u{441}me")));
        assert!(!is_known_publisher(&list, Some("\u{ff21}cme")));
        assert!(!is_known_publisher(&list, Some("Ac\u{200b}me")));
        assert_ne!(
            normalize_publisher(Some("\u{410}cme")),
            normalize_publisher(Some("Acme"))
        );
    }

    #[test]
    fn missing_or_empty_publisher_is_never_recorded_and_always_unknown() {
        assert_eq!(normalize_publisher(None), None);
        assert_eq!(normalize_publisher(Some("")), None);
        assert_eq!(normalize_publisher(Some(" \t\u{3000}")), None);
        // 記録に空文字が紛れ込んでいても、未知のまま。
        let list = known(&["", "Acme"]);
        assert!(!is_known_publisher(&list, None));
        assert!(!is_known_publisher(&list, Some("")));
        assert!(!is_known_publisher(&list, Some("   ")));
    }

    #[test]
    fn length_is_one_to_sixty_four_chars() {
        let max = "あ".repeat(MAX_PUBLISHER_CHARS);
        assert_eq!(
            normalize_publisher(Some(&max)).as_deref(),
            Some(max.as_str())
        );
        assert_eq!(normalize_publisher(Some("a")).as_deref(), Some("a"));
        let over = "あ".repeat(MAX_PUBLISHER_CHARS + 1);
        assert_eq!(normalize_publisher(Some(&over)), None);
        // 前後の空白を除いた後の長さで数える。
        let padded = format!("  {max}  ");
        assert_eq!(
            normalize_publisher(Some(&padded)).as_deref(),
            Some(max.as_str())
        );
        // 長すぎるものは、記録にあっても既知にならない。
        assert!(!is_known_publisher(&known(&[&over]), Some(&over)));
    }
}
