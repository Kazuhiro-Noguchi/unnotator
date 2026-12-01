//! 文字列の共通の扱い（Unicode 正規化）。

use unicode_normalization::UnicodeNormalization;

/// Unicode の NFC（合成済みの形）に正規化する。
pub fn normalize_nfc(text: &str) -> String {
    text.nfc().collect()
}

#[cfg(test)]
mod tests {
    use super::normalize_nfc;

    #[test]
    fn composed_and_decomposed_give_the_same_result() {
        let composed = "caf\u{e9}\u{30ac}";
        let decomposed = "cafe\u{301}\u{30ab}\u{3099}";
        assert_ne!(composed, decomposed);
        assert_eq!(normalize_nfc(composed), normalize_nfc(decomposed));
        assert_eq!(normalize_nfc(decomposed), composed);
    }

    #[test]
    fn already_nfc_is_unchanged() {
        for s in ["", "plain", "caf\u{e9}", "日本語 テキスト"] {
            assert_eq!(normalize_nfc(s), s);
        }
    }
}
