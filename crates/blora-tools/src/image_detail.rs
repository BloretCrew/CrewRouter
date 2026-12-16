// SPDX-License-Identifier: GPL-3.0-or-later
// Copyright (C) 2026 Blora Agent contributors

use blora_content::ImageDetail;

pub(super) fn parse_detail(value: &str) -> ImageDetail {
    match value {
        "low" => ImageDetail::Low,
        "high" => ImageDetail::High,
        _ => ImageDetail::Auto,
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn parses_supported_image_detail_hints_and_defaults_unknown_values() {
        assert_eq!(parse_detail("low"), ImageDetail::Low);
        assert_eq!(parse_detail("high"), ImageDetail::High);
        assert_eq!(parse_detail("auto"), ImageDetail::Auto);
        assert_eq!(parse_detail("unexpected"), ImageDetail::Auto);
    }
}
