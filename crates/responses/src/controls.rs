use serde_json::Value;

use crate::Object;

/// The message flag for Discord's newer layout, where a message's components are its content.
const COMPONENTS_V2: i64 = 1 << 15;

/// Whether a message uses the newer layout.
pub fn uses_components_v2(body: &Object) -> bool {
    body.get("flags")
        .and_then(Value::as_f64)
        .is_some_and(|flags| flags as i64 & COMPONENTS_V2 != 0)
}

/// Puts the bot's own rows, such as page buttons, on a rendered message. A classic message swaps
/// its rows for them. A message using the newer layout gets them underneath, since its components
/// are its content.
pub fn with_control_rows(mut body: Object, rows: Vec<Value>) -> Object {
    let mut components = Vec::new();
    if uses_components_v2(&body)
        && let Some(Value::Array(existing)) = body.get_mut("components")
    {
        components.append(existing);
    }
    components.extend(rows);
    body.insert("components".to_owned(), Value::Array(components));
    body
}
