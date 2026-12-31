//! The buttons that turn a list's pages.

use serde_json::{Value, json};

/// Makes the buttons, or none when there's only one page.
///
/// # Arguments
///
/// * `prefix` - How their IDs start, such as `il:`.
/// * `state` - All it takes to make the list again.
/// * `page` - The page that's shown, from 1.
pub fn page_rows(prefix: &str, state: &str, page: i64, pages: i64) -> Vec<Value> {
    if pages <= 1 {
        return Vec::new();
    }
    let button = |direction: &str, label: &str, is_off: bool| {
        json!({
            "type": 2,
            "style": 1,
            "label": label,
            "custom_id": format!("{prefix}{direction}:{state}:{page}"),
            "disabled": is_off,
        })
    };
    let (is_first, is_last) = (page == 1, page == pages);
    vec![json!({
        "type": 1,
        "components": [
            button("f", "«", is_first),
            button("p", "←", is_first),
            {
                "type": 2,
                "style": 2,
                "label": format!("{page} / {pages}"),
                "custom_id": format!("{prefix}page"),
                "disabled": true,
            },
            button("n", "→", is_last),
            button("l", "»", is_last),
        ],
    })]
}

/// Gets the page that a button leads to. Lists stop at their last page.
///
/// # Arguments
///
/// * `direction` - The first part of the button's ID after its prefix.
/// * `page` - The last part, which is the page it was on.
pub fn turned_page(direction: &str, page: &str) -> Option<i64> {
    let page: i64 = page.parse().ok().filter(|page| *page >= 1)?;
    match direction {
        "f" => Some(1),
        "p" => Some(page - 1),
        "n" => Some(page.saturating_add(1)),
        "l" => Some(i64::MAX),
        _ => None,
    }
}
