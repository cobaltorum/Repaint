//! Checks a message's components: where each may go, its fields, and how many fit.

use std::collections::HashSet;

use repaint_text::{is_whitespace, trim};
use serde_json::Value;

use crate::actions::is_snowflake;
use crate::condition::is_truthy;
use crate::controls::uses_components_v2;
use crate::message::{Issue, is_integer};
use crate::shorten::is_longer;
use crate::{Object, PathPart, at};

pub(crate) const MAX_TEXT: usize = 4_000;
pub(crate) const MAX_LABEL: usize = 80;
pub(crate) const MAX_PLACEHOLDER: usize = 150;
pub(crate) const MAX_OPTION: usize = 100;

const ACTION_ROW: i64 = 1;
const BUTTON: i64 = 2;
const STRING_SELECT: i64 = 3;
const USER_SELECT: i64 = 5;
const ROLE_SELECT: i64 = 6;
const MENTIONABLE_SELECT: i64 = 7;
const CHANNEL_SELECT: i64 = 8;
const SECTION: i64 = 9;
const TEXT_DISPLAY: i64 = 10;
const THUMBNAIL: i64 = 11;
const MEDIA_GALLERY: i64 = 12;
const FILE: i64 = 13;
const SEPARATOR: i64 = 14;
const CONTAINER: i64 = 17;

const LINK_BUTTON: i64 = 5;
const PREMIUM_BUTTON: i64 = 6;

const SELECTS: &[i64] = &[
    STRING_SELECT,
    USER_SELECT,
    ROLE_SELECT,
    MENTIONABLE_SELECT,
    CHANNEL_SELECT,
];
const IN_ACTION_ROW: &[i64] = &[
    BUTTON,
    STRING_SELECT,
    USER_SELECT,
    ROLE_SELECT,
    MENTIONABLE_SELECT,
    CHANNEL_SELECT,
];
const IN_CONTAINER: &[i64] = &[
    ACTION_ROW,
    SECTION,
    TEXT_DISPLAY,
    MEDIA_GALLERY,
    FILE,
    SEPARATOR,
];
const IN_MESSAGE: &[i64] = &[
    ACTION_ROW,
    SECTION,
    TEXT_DISPLAY,
    MEDIA_GALLERY,
    FILE,
    SEPARATOR,
    CONTAINER,
];

/// The channel types a channel dropdown can offer.
const SELECTABLE_CHANNELS: [i64; 10] = [0, 2, 4, 5, 10, 11, 12, 13, 15, 16];

/// Checks a rendered message's components. Fields Discord added since are let through.
pub(crate) fn check(body: &Object) -> Result<(), Issue> {
    let is_v2 = uses_components_v2(body);
    let has_embeds = body
        .get("embeds")
        .and_then(Value::as_array)
        .is_some_and(|embeds| !embeds.is_empty());
    let root = at!([], "components");

    if is_v2 && (body.contains_key("content") || has_embeds) {
        return fail(
            "Components V2 uses text displays and containers instead of content and embeds.",
            root,
        );
    }
    let components = match body.get("components") {
        None => return Ok(()),
        Some(Value::Array(components)) => components,
        Some(_) => return fail("Response components must be an array.", root),
    };
    if !is_v2 && components.len() > 5 {
        return fail("A legacy message allows at most 5 action rows.", root);
    }

    let mut checker = Checker::default();
    for (index, component) in components.iter().enumerate() {
        let allowed = if is_v2 { IN_MESSAGE } else { &[ACTION_ROW] };
        checker.check(Some(component), &at!(root, index), allowed)?;
    }
    Ok(())
}

fn fail<T>(message: impl Into<String>, path: Vec<PathPart>) -> Result<T, Issue> {
    Err(Issue::new("response.invalid_components", message, path))
}

/// Whether the field is absent or text that fits.
fn is_optional_text(value: Option<&Value>, limit: usize) -> bool {
    value.is_none_or(|value| value.as_str().is_some_and(|text| !is_longer(text, limit)))
}

/// Text that fits and isn't blank.
fn required_text(value: Option<&Value>, limit: usize) -> Option<&str> {
    value
        .and_then(Value::as_str)
        .filter(|text| !is_longer(text, limit) && !trim(text).is_empty())
}

fn is_optional_boolean(value: Option<&Value>) -> bool {
    value.is_none_or(Value::is_boolean)
}

/// A field, where `null` counts as absent.
fn present<'a>(object: &'a Value, key: &str) -> Option<&'a Value> {
    object.get(key).filter(|value| !value.is_null())
}

fn is_id(value: Option<&Value>) -> bool {
    value.and_then(Value::as_str).is_some_and(is_snowflake)
}

fn integer(value: Option<&Value>, minimum: i64, maximum: i64) -> Option<i64> {
    let value = value.filter(|value| is_integer(value, minimum, maximum))?;
    value.as_f64().map(|number| number as i64)
}

fn is_attachment(url: &str) -> bool {
    url.strip_prefix("attachment://")
        .is_some_and(|name| !name.is_empty() && !name.contains('/'))
}

fn is_web_url(url: &str) -> bool {
    url.strip_prefix("https://")
        .or_else(|| url.strip_prefix("http://"))
        .is_some_and(|rest| !rest.is_empty() && !rest.contains(is_whitespace))
}

/// Whether the object's `media` points at a web page or an uploaded file.
fn has_media(object: &Value) -> bool {
    let url = object
        .get("media")
        .and_then(|media| media.get("url"))
        .and_then(Value::as_str);
    url.is_some_and(|url| is_web_url(url) || is_attachment(url))
}

/// What has been seen in one message.
#[derive(Default)]
struct Checker<'a> {
    ids: HashSet<i64>,
    custom_ids: HashSet<&'a str>,
    count: usize,
}

impl<'a> Checker<'a> {
    fn check(
        &mut self,
        component: Option<&'a Value>,
        path: &[PathPart],
        allowed: &[i64],
    ) -> Result<(), Issue> {
        self.count += 1;
        if self.count > 40 {
            return fail(
                "A Components V2 message allows at most 40 components, including nested children and accessories.",
                path.to_vec(),
            );
        }

        let kind = component
            .and_then(|component| integer(component.get("type"), 0, 255))
            .filter(|kind| allowed.contains(kind));
        let (Some(component), Some(kind)) = (component, kind) else {
            return fail(
                "This component type is not allowed in this position.",
                path.to_vec(),
            );
        };

        if let Some(id) = component.get("id") {
            let id = integer(Some(id), 0, i64::from(u32::MAX));
            if !id.is_some_and(|id| id == 0 || self.ids.insert(id)) {
                return fail(
                    "Component IDs must be unique unsigned 32-bit integers (or 0 for automatic assignment).",
                    at!(path, "id"),
                );
            }
        }
        for key in ["disabled", "spoiler", "divider"] {
            if !is_optional_boolean(component.get(key)) {
                return fail(format!("{key} must be a boolean."), at!(path, key));
            }
        }

        let style = component.get("style").and_then(Value::as_f64);
        let is_action_button = kind == BUTTON
            && style != Some(LINK_BUTTON as f64)
            && style != Some(PREMIUM_BUTTON as f64);
        if is_action_button || SELECTS.contains(&kind) {
            let id = required_text(component.get("custom_id"), 100);
            if !id.is_some_and(|id| self.custom_ids.insert(id)) {
                return fail(
                    "Action identifiers must contain 1–100 characters and be unique in the message.",
                    at!(path, "custom_id"),
                );
            }
        }

        match kind {
            BUTTON => check_button(component, path),
            kind if SELECTS.contains(&kind) => check_select(component, kind, path),
            TEXT_DISPLAY if required_text(component.get("content"), MAX_TEXT).is_none() => fail(
                "Text displays need 1–4000 characters.",
                at!(path, "content"),
            ),
            THUMBNAIL
                if !has_media(component)
                    || !is_optional_text(present(component, "description"), 1_024) =>
            {
                fail(
                    "Thumbnails need a media URL and alt text of at most 1024 characters.",
                    path.to_vec(),
                )
            }
            MEDIA_GALLERY => check_gallery(component, path),
            FILE => {
                let url = component
                    .get("file")
                    .and_then(|file| file.get("url"))
                    .and_then(Value::as_str);
                if !url.is_some_and(is_attachment) {
                    return fail(
                        "File components must reference an uploaded attachment using attachment://filename.",
                        at!(path, "file"),
                    );
                }
                Ok(())
            }
            SEPARATOR
                if component
                    .get("spacing")
                    .is_some_and(|spacing| !is_integer(spacing, 1, 2)) =>
            {
                fail(
                    "Separator spacing must be small (1) or large (2).",
                    at!(path, "spacing"),
                )
            }
            CONTAINER
                if present(component, "accent_color")
                    .is_some_and(|color| !is_integer(color, 0, 0xff_ffff)) =>
            {
                fail(
                    "Container accent colors must be RGB integers or null.",
                    at!(path, "accent_color"),
                )
            }
            ACTION_ROW | SECTION | CONTAINER => self.check_layout(component, kind, path),
            _ => Ok(()),
        }
    }

    fn check_layout(
        &mut self,
        component: &'a Value,
        kind: i64,
        path: &[PathPart],
    ) -> Result<(), Issue> {
        let (maximum, allowed): (usize, &[i64]) = match kind {
            ACTION_ROW => (5, IN_ACTION_ROW),
            SECTION => (3, &[TEXT_DISPLAY]),
            _ => (40, IN_CONTAINER),
        };

        let path_to_children = at!(path, "components");
        let Some(children) = component
            .get("components")
            .and_then(Value::as_array)
            .filter(|children| (1..=maximum).contains(&children.len()))
        else {
            return fail(
                format!("This layout needs between 1 and {maximum} children."),
                path_to_children,
            );
        };

        if kind == ACTION_ROW {
            let kinds: Vec<_> = children
                .iter()
                .map(|child| integer(child.get("type"), 0, 255))
                .collect();
            let has_buttons = kinds.iter().all(|kind| *kind == Some(BUTTON));
            let has_select = matches!(kinds[..], [Some(kind)] if SELECTS.contains(&kind));
            if !has_buttons && !has_select {
                return fail(
                    "An action row holds up to five buttons or one select menu.",
                    path_to_children,
                );
            }
        }

        for (index, child) in children.iter().enumerate() {
            self.check(Some(child), &at!(path_to_children, index), allowed)?;
        }
        if kind == SECTION {
            self.check(
                component.get("accessory"),
                &at!(path, "accessory"),
                &[BUTTON, THUMBNAIL],
            )?;
        }
        Ok(())
    }
}

fn check_button(button: &Value, path: &[PathPart]) -> Result<(), Issue> {
    let Some(style) = integer(button.get("style"), 1, 6) else {
        return fail("Choose a button style from 1 to 6.", at!(path, "style"));
    };
    let has = |key: &str| button.get(key).is_some();

    if style == PREMIUM_BUTTON {
        if !is_id(button.get("sku_id"))
            || ["custom_id", "label", "url", "emoji"].into_iter().any(has)
        {
            return fail(
                "Premium buttons need a SKU ID and cannot have a label, emoji, URL, or action identifier.",
                path.to_vec(),
            );
        }
        return Ok(());
    }

    let is_filled = |key: &str| button.get(key).is_some_and(is_truthy);
    if !is_optional_text(button.get("label"), MAX_LABEL)
        || (!is_filled("label") && !is_filled("emoji"))
    {
        return fail(
            "Buttons need a label (up to 80 characters) or an emoji.",
            at!(path, "label"),
        );
    }
    if let Some(emoji) = button.get("emoji")
        && !(emoji.is_object()
            && (emoji.get("name").is_some_and(is_truthy) || is_id(emoji.get("id"))))
    {
        return fail(
            "Choose a Unicode emoji name or custom emoji ID.",
            at!(path, "emoji"),
        );
    }

    let has_right_fields = if style == LINK_BUTTON {
        let url = button.get("url").and_then(Value::as_str);
        url.is_some_and(|url| is_web_url(url) && !is_longer(url, 512))
            && !has("custom_id")
            && !has("sku_id")
    } else {
        !has("url") && !has("sku_id")
    };
    if !has_right_fields {
        return fail(
            "Link buttons need an HTTP(S) URL and no action identifier. Other buttons cannot have a URL or SKU ID.",
            path.to_vec(),
        );
    }
    Ok(())
}

fn check_select(select: &Value, kind: i64, path: &[PathPart]) -> Result<(), Issue> {
    let limit = |key, lowest| match present(select, key) {
        None => Some(1),
        value => integer(value, lowest, 25),
    };
    let (minimum, maximum) = match (limit("min_values", 0), limit("max_values", 1)) {
        (Some(minimum), Some(maximum)) if minimum <= maximum => {
            (minimum as usize, maximum as usize)
        }
        _ => {
            return fail(
                "Select minimum must be 0–25 and no greater than maximum (1–25).",
                path.to_vec(),
            );
        }
    };
    if !is_optional_text(select.get("placeholder"), MAX_PLACEHOLDER) {
        return fail(
            "Select placeholders may contain up to 150 characters.",
            at!(path, "placeholder"),
        );
    }

    if kind == STRING_SELECT {
        check_options(select, maximum, &at!(path, "options"))?;
    } else {
        check_default_values(select, kind, minimum, maximum, &at!(path, "default_values"))?;
    }

    if let Some(types) = select.get("channel_types") {
        let is_selectable = |kind: &Value| {
            integer(Some(kind), 0, 255).is_some_and(|kind| SELECTABLE_CHANNELS.contains(&kind))
        };
        if kind != CHANNEL_SELECT
            || !types
                .as_array()
                .is_some_and(|types| types.iter().all(is_selectable))
        {
            return fail(
                "Choose supported channel types for a channel select.",
                at!(path, "channel_types"),
            );
        }
    }
    Ok(())
}

fn check_options(select: &Value, maximum: usize, path: &[PathPart]) -> Result<(), Issue> {
    let options = select.get("options").and_then(Value::as_array);
    let Some(options) = options.filter(|options| (maximum..=25).contains(&options.len())) else {
        return fail(
            "String selects need 1–25 options and enough options for their maximum selections.",
            path.to_vec(),
        );
    };

    let mut values = HashSet::new();
    for (index, option) in options.iter().enumerate() {
        let value = required_text(option.get("value"), MAX_OPTION);
        if required_text(option.get("label"), MAX_OPTION).is_none()
            || !is_optional_text(option.get("description"), MAX_OPTION)
            || !value.is_some_and(|value| values.insert(value))
        {
            return fail(
                "Each select option needs a label and unique value (1–100 characters), with an optional description up to 100 characters.",
                at!(path, index),
            );
        }
    }

    let defaults = options
        .iter()
        .filter(|option| option.get("default") == Some(&Value::Bool(true)));
    if defaults.count() > maximum {
        return fail(
            "Default selections exceed the select maximum.",
            path.to_vec(),
        );
    }
    Ok(())
}

fn check_default_values(
    select: &Value,
    kind: i64,
    minimum: usize,
    maximum: usize,
    path: &[PathPart],
) -> Result<(), Issue> {
    let Some(defaults) = select.get("default_values") else {
        return Ok(());
    };
    let Some(defaults) = defaults
        .as_array()
        .filter(|defaults| defaults.is_empty() || (minimum..=maximum).contains(&defaults.len()))
    else {
        return fail(
            "Default selections must fit the select minimum and maximum.",
            path.to_vec(),
        );
    };

    let allowed: &[&str] = match kind {
        USER_SELECT => &["user"],
        ROLE_SELECT => &["role"],
        MENTIONABLE_SELECT => &["user", "role"],
        _ => &["channel"],
    };
    let mut seen = HashSet::new();
    for (index, default) in defaults.iter().enumerate() {
        let target = default
            .get("type")
            .and_then(Value::as_str)
            .filter(|kind| allowed.contains(kind));
        let id = default
            .get("id")
            .and_then(Value::as_str)
            .filter(|id| is_snowflake(id));
        if target.is_none() || id.is_none() || !seen.insert((target, id)) {
            return fail(
                "Default selections need unique server IDs and a matching user, role, or channel type.",
                at!(path, index),
            );
        }
    }
    Ok(())
}

fn check_gallery(gallery: &Value, path: &[PathPart]) -> Result<(), Issue> {
    let path = at!(path, "items");
    let items = gallery.get("items").and_then(Value::as_array);
    let Some(items) = items.filter(|items| (1..=10).contains(&items.len())) else {
        return fail("Media galleries need 1–10 items.", path);
    };

    for (index, item) in items.iter().enumerate() {
        if !has_media(item)
            || !is_optional_text(present(item, "description"), 1_024)
            || !is_optional_boolean(item.get("spoiler"))
        {
            return fail(
                "Each gallery item needs a media URL, optional alt text (up to 1024 characters), and a boolean spoiler setting.",
                at!(path, index),
            );
        }
    }
    Ok(())
}
