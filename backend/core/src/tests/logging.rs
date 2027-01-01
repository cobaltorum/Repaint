use std::sync::LazyLock;

use serde::de::DeserializeOwned;
use serde_json::Value;

use crate::lib::logging;

/// What the TypeScript version writes about the same channels and roles; see `tests/record.ts`.
static RECORDED: LazyLock<Value> =
    LazyLock::new(|| serde_json::from_str(include_str!("../../tests/recorded.json")).unwrap());

fn compare<Kind: DeserializeOwned>(list: &str, values: impl Fn(&Kind) -> logging::Values) {
    for known in RECORDED["logs"][list].as_array().unwrap() {
        let read = serde_json::from_value(known["raw"].clone()).unwrap();
        let ours = logging::describe(Some(&values(&read)));
        assert_eq!(ours, known["text"].as_str().unwrap());
    }
}

#[test]
fn describes_channels_and_roles_like_the_typescript_version() {
    compare("channels", logging::channel_values);
    compare("roles", logging::role_values);
}

#[test]
fn lists_changes_like_the_typescript_version() {
    let values = |list: &[(&'static str, &str)]| -> logging::Values {
        let list = list.iter();
        list.map(|(name, value)| (*name, (*value).to_owned()))
            .collect()
    };
    let before = values(&[("Name", "a"), ("Topic", "b"), ("Old", "c")]);
    let after = values(&[("Name", "b"), ("Topic", "b"), ("New", "d")]);
    let ours = logging::differences(Some(&before), Some(&after));
    assert_eq!(ours, RECORDED["logs"]["changes"].as_str().unwrap());
}
