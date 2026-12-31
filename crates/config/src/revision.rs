//! Tells whether settings changed since they were loaded.

use std::fmt::Write;

use repaint_text::format_number;
use serde_json::Value;
use sha2::{Digest, Sha256};

/// Hashes settings so that the order of their keys doesn't matter. The database stores them as
/// jsonb, which reorders keys.
pub fn revision(settings: &Value) -> String {
    let mut hash = String::with_capacity(64);
    for byte in Sha256::digest(stable_json(settings)) {
        let _ = write!(hash, "{byte:02x}");
    }
    hash
}

/// Writes JSON as JavaScript does, with sorted keys.
pub(crate) fn stable_json(value: &Value) -> String {
    let mut json = String::new();
    write_value(value, &mut json);
    json
}

fn write_value(value: &Value, json: &mut String) {
    match value {
        Value::Number(number) => {
            json.push_str(&format_number(number.as_f64().unwrap_or_default()));
        }
        Value::Array(items) => {
            json.push('[');
            for (index, item) in items.iter().enumerate() {
                if index > 0 {
                    json.push(',');
                }
                write_value(item, json);
            }
            json.push(']');
        }
        Value::Object(fields) => {
            let mut keys: Vec<&String> = fields.keys().collect();
            keys.sort_by_cached_key(|key| {
                (
                    array_index(key).unwrap_or(u32::MAX),
                    key.encode_utf16().collect::<Vec<_>>(),
                )
            });
            json.push('{');
            for (index, key) in keys.into_iter().enumerate() {
                if index > 0 {
                    json.push(',');
                }
                let _ = write!(json, "{}:", Value::from(key.as_str()));
                write_value(&fields[key], json);
            }
            json.push('}');
        }
        _ => {
            let _ = write!(json, "{value}");
        }
    }
}

/// JavaScript objects list keys that are array indexes first, from lowest to highest.
fn array_index(key: &str) -> Option<u32> {
    let index: u32 = key.parse().ok()?;
    (index < u32::MAX && index.to_string() == key).then_some(index)
}
