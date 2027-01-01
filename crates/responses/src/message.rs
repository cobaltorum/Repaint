//! Checks a rendered message against Discord's limits and turns its actions into custom IDs.

use std::collections::HashSet;

use repaint_text::{is_whitespace, length, trim};
use serde::Serialize;
use serde_json::Value;

use crate::{
    Object, PathPart, at,
    compile::is_truthy,
    defaults::{ACTION_BUTTON_PREFIX, ACTION_SELECT_PREFIX, Action, find_action, is_snowflake},
    render::{is_longer, truncate},
};

const MAX_CONTENT: usize = 2_000;
const MAX_TITLE: usize = 256;
const MAX_DESCRIPTION: usize = 4_096;
const MAX_NAME: usize = 256;
const MAX_FOOTER: usize = 2_048;
const MAX_FIELD_VALUE: usize = 1_024;

const EMBED_KEYS: [&str; 12] = [
    "author",
    "color",
    "description",
    "fields",
    "footer",
    "image",
    "thumbnail",
    "timestamp",
    "title",
    "type",
    "url",
    "video",
];

/// Why Discord would refuse a message, written for whoever is editing its template.
#[derive(Clone, Debug, PartialEq, Serialize)]
pub struct Issue {
    pub code: &'static str,
    pub message: String,
    #[serde(skip_serializing_if = "Vec::is_empty")]
    pub path: Vec<PathPart>,
}

impl Issue {
    pub(crate) fn new(code: &'static str, message: impl Into<String>, path: Vec<PathPart>) -> Self {
        Self {
            code,
            message: message.into(),
            path,
        }
    }

    /// Whether text running past one of Discord's limits could be the cause.
    pub(crate) fn is_about_length(&self) -> bool {
        [
            "response.content_too_long",
            "response.embed_property_too_long",
            "response.invalid_embed_author",
            "response.invalid_embed_footer",
            "response.invalid_embed_field",
            "response.invalid_components",
        ]
        .contains(&self.code)
    }
}

/// Removes what rendered empty, fills in action IDs and checks the rest. Says whether there's
/// anything left to send.
pub(crate) fn finish(body: &mut Object) -> Result<bool, Issue> {
    let embeds = clean_up(body);
    let actions = apply_actions(body);

    let has_items = |key| {
        body.get(key)
            .and_then(Value::as_array)
            .is_some_and(|items| !items.is_empty())
    };
    if !has_text(body.get("content")) && !has_items("embeds") && !has_items("components") {
        return Ok(false);
    }

    actions?;
    embeds?;
    check(body)?;

    Ok(true)
}

/// Shortens every text over Discord's limit for it, and says whether there was any.
pub(crate) fn shorten(body: &mut Object) -> bool {
    let mut shortened = fit(body, "content", MAX_CONTENT);

    for embed in objects(body.get_mut("embeds")) {
        shortened |= fit(embed, "title", MAX_TITLE);
        shortened |= fit(embed, "description", MAX_DESCRIPTION);

        if let Some(Value::Object(author)) = embed.get_mut("author") {
            shortened |= fit(author, "name", MAX_NAME);
        }

        if let Some(Value::Object(footer)) = embed.get_mut("footer") {
            shortened |= fit(footer, "text", MAX_FOOTER);
        }

        for field in objects(embed.get_mut("fields")) {
            shortened |= fit(field, "name", MAX_NAME);
            shortened |= fit(field, "value", MAX_FIELD_VALUE);
        }
    }

    for component in objects(body.get_mut("components")) {
        shortened |= shorten_component(component);
    }

    shortened
}

fn shorten_component(component: &mut Object) -> bool {
    let mut shortened = match component.get("type").and_then(Value::as_f64) {
        Some(10.0) => fit(component, "content", MAX_TEXT),
        Some(2.0) => fit(component, "label", MAX_LABEL),
        Some(3.0..=8.0) => fit(component, "placeholder", MAX_PLACEHOLDER),
        _ => false,
    };

    for option in objects(component.get_mut("options")) {
        shortened |= fit(option, "label", MAX_OPTION);
        shortened |= fit(option, "description", MAX_OPTION);
    }

    for child in objects(component.get_mut("components")) {
        shortened |= shorten_component(child);
    }

    if let Some(Value::Object(accessory)) = component.get_mut("accessory") {
        shortened |= shorten_component(accessory);
    }

    shortened
}

fn fit(object: &mut Object, key: &str, limit: usize) -> bool {
    match object.get_mut(key) {
        Some(Value::String(text)) if is_longer(text, limit) => {
            *text = truncate(text, limit);
            true
        }
        _ => false,
    }
}

/// The objects in a list, or nothing when it isn't one.
fn objects(list: Option<&mut Value>) -> impl Iterator<Item = &mut Object> {
    list.and_then(Value::as_array_mut)
        .into_iter()
        .flatten()
        .filter_map(Value::as_object_mut)
}

fn has_text(value: Option<&Value>) -> bool {
    value
        .and_then(Value::as_str)
        .is_some_and(|text| !trim(text).is_empty())
}

fn remove_empty_text(object: &mut Object, key: &str) {
    if object.get(key).is_some_and(Value::is_string) && !has_text(object.get(key)) {
        object.shift_remove(key);
    }
}

/// Replaces each `$action` with the custom ID or option value the bot routes, so Discord only
/// receives its own fields. Every action is replaced, even after a problem.
fn apply_actions(body: &mut Object) -> Result<(), Issue> {
    let mut actions = Actions::default();
    if let Some(components) = body.get_mut("components") {
        actions.visit(components, &at!([], "components"));
    }
    actions.problem.map_or(Ok(()), Err)
}

#[derive(Default)]
struct Actions {
    buttons: usize,
    selects: usize,
    /// The first problem found.
    problem: Option<Issue>,
}

impl Actions {
    fn visit(&mut self, component: &mut Value, path: &[PathPart]) {
        let component = match component {
            Value::Array(components) => {
                for (index, component) in components.iter_mut().enumerate() {
                    self.visit(component, &at!(path, index));
                }
                return;
            }
            Value::Object(component) => component,
            _ => return,
        };

        let kind = component.get("type").and_then(Value::as_f64);
        if kind == Some(2.0) && component.contains_key("$action") {
            self.apply_to_button(component, path);
        }

        if kind == Some(3.0) {
            self.apply_to_select(component, path);
        }

        for key in ["components", "accessory"] {
            if let Some(child) = component.get_mut(key) {
                self.visit(child, &at!(path, key));
            }
        }
    }

    fn apply_to_button(&mut self, button: &mut Object, path: &[PathPart]) {
        if matches!(button.get("style").and_then(Value::as_f64), Some(5.0 | 6.0)) {
            button.shift_remove("$action");
            button.shift_remove("$target");
            self.report(
                "response.link_button_action",
                "Link and purchase buttons can't run actions.",
                path,
            );
        } else if let Some((action, target)) = self.take(button, path) {
            // The position keeps two buttons with the same action and target apart, which Discord
            // requires.
            let id = format!(
                "{ACTION_BUTTON_PREFIX}{}:{target}:{}",
                action.id, self.buttons
            );
            button.insert("custom_id".to_owned(), id.into());
            self.buttons += 1;
        }
    }

    fn apply_to_select(&mut self, select: &mut Object, path: &[PathPart]) {
        let path = at!(path, "options");
        let options: Vec<_> = objects(select.get_mut("options")).collect();
        let actions = options
            .iter()
            .filter(|option| option.contains_key("$action"))
            .count();
        if actions == 0 {
            return;
        }

        if actions != options.len() {
            self.report(
                "response.mixed_action_options",
                "Every option in a dropdown that runs actions needs an action.",
                &path,
            );
        }

        for (index, option) in options.into_iter().enumerate() {
            if option.contains_key("$action")
                && let Some((action, target)) = self.take(option, &at!(path, index))
            {
                option.insert("value".to_owned(), format!("{}:{target}", action.id).into());
            }
        }

        select.insert(
            "custom_id".to_owned(),
            format!("{ACTION_SELECT_PREFIX}{}", self.selects).into(),
        );
        self.selects += 1;
    }

    /// Takes the action and its target off a button or option, when they can run.
    fn take(
        &mut self,
        holder: &mut Object,
        path: &[PathPart],
    ) -> Option<(&'static Action, String)> {
        let id = holder.shift_remove("$action");
        let target = holder.shift_remove("$target");
        let target = trim(target.as_ref().and_then(Value::as_str).unwrap_or_default());

        // Compiling refuses unknown actions.
        let action = find_action(id.as_ref().and_then(Value::as_str)?)?;

        if !target.is_empty() && !action.accepts(target) {
            let shown: Vec<u16> = target.encode_utf16().take(40).collect();
            let shown = String::from_utf16_lossy(&shown);
            self.report(
                "response.invalid_action_target",
                format!(
                    "\"{}\" needs an ID as its target, but got \"{shown}\".",
                    action.label
                ),
                path,
            );

            return None;
        }
        if target.is_empty() && action.needs_target() {
            self.report(
                "response.missing_action_target",
                format!("\"{}\" has no target, so it can't run.", action.label),
                path,
            );
            return None;
        }

        Some((action, target.to_owned()))
    }

    fn report(&mut self, code: &'static str, message: impl Into<String>, path: &[PathPart]) {
        self.problem
            .get_or_insert_with(|| Issue::new(code, message, path.to_vec()));
    }
}

/// Removes empty fields and embeds, then checks the embeds that are left.
fn clean_up(body: &mut Object) -> Result<(), Issue> {
    remove_empty_text(body, "content");

    if body
        .get("components")
        .and_then(Value::as_array)
        .is_some_and(Vec::is_empty)
    {
        body.shift_remove("components");
    }

    let Some(Value::Array(embeds)) = body.get_mut("embeds") else {
        return Ok(());
    };

    embeds.retain_mut(|embed| embed.as_object_mut().is_some_and(clean_up_embed));

    if embeds.is_empty() {
        body.shift_remove("embeds");
        return Ok(());
    }
    if embeds.len() > 10 {
        return Err(Issue::new(
            "response.too_many_embeds",
            "A response cannot contain more than 10 embeds.",
            at!([], "embeds"),
        ));
    }

    let mut characters = 0;
    for (index, embed) in embeds.iter().filter_map(Value::as_object).enumerate() {
        characters += check_embed(embed, &at!([], "embeds", index))?;
    }

    if characters > 6_000 {
        return Err(Issue::new(
            "response.embeds_too_long",
            "Response embeds exceed Discord's combined 6,000-character limit.",
            at!([], "embeds"),
        ));
    }

    Ok(())
}

/// Removes an embed's empty fields, and says whether anything visible is left.
fn clean_up_embed(embed: &mut Object) -> bool {
    for key in ["title", "description", "url", "timestamp"] {
        remove_empty_text(embed, key);
    }

    for key in ["image", "thumbnail"] {
        if !embed
            .get(key)
            .is_some_and(|media| has_text(media.get("url")))
        {
            embed.shift_remove(key);
        }
    }

    for (key, required) in [("author", "name"), ("footer", "text")] {
        if let Some(Value::Object(part)) = embed.get_mut(key) {
            if key == "author" {
                remove_empty_text(part, "url");
            }
            remove_empty_text(part, "icon_url");
            if !has_text(part.get(required)) {
                embed.shift_remove(key);
            }
        }
    }

    if let Some(Value::Array(fields)) = embed.get_mut("fields") {
        fields.retain(|field| has_text(field.get("name")) && has_text(field.get("value")));
        if fields.is_empty() {
            embed.shift_remove("fields");
        }
    }

    [
        "title",
        "description",
        "author",
        "footer",
        "fields",
        "image",
        "thumbnail",
    ]
    .iter()
    .any(|key| embed.contains_key(*key))
}

fn check(body: &Object) -> Result<(), Issue> {
    match body.get("content") {
        None => {}
        Some(Value::String(content)) if is_longer(content, MAX_CONTENT) => {
            return Err(Issue::new(
                "response.content_too_long",
                "Response content exceeds Discord's 2,000-character limit.",
                at!([], "content"),
            ));
        }
        Some(Value::String(_)) => {}
        Some(_) => {
            return Err(Issue::new(
                "response.invalid_content",
                "Response content must be a string.",
                at!([], "content"),
            ));
        }
    }

    if body.get("embeds").is_some_and(|embeds| !embeds.is_array()) {
        return Err(Issue::new(
            "response.invalid_embeds",
            "Response embeds must be an array.",
            at!([], "embeds"),
        ));
    }

    check_components(body)?;

    if body
        .get("allowed_mentions")
        .is_some_and(|mentions| !mentions.is_object())
    {
        return Err(Issue::new(
            "response.invalid_allowed_mentions",
            "Response allowed_mentions must be an object.",
            at!([], "allowed_mentions"),
        ));
    }
    if body.get("flags").is_some_and(|flags| !flags.is_number()) {
        return Err(Issue::new(
            "response.invalid_flags",
            "Response flags must be numeric.",
            at!([], "flags"),
        ));
    }

    Ok(())
}

/// Checks one embed and counts the characters that go towards the limit all embeds share.
fn check_embed(embed: &Object, path: &[PathPart]) -> Result<usize, Issue> {
    let mut characters = 0;

    if let Some(key) = embed.keys().find(|key| !EMBED_KEYS.contains(&key.as_str())) {
        return Err(Issue::new(
            "response.unknown_embed_property",
            format!("The rendered embed contains unknown property \"{key}\"."),
            at!(path, key.as_str()),
        ));
    }

    let not_text = |key: &str| {
        Issue::new(
            "response.invalid_embed_property",
            format!("Embed {key} must be a string."),
            at!(path, key),
        )
    };

    for (key, limit) in [("title", MAX_TITLE), ("description", MAX_DESCRIPTION)] {
        let Some(value) = embed.get(key) else {
            continue;
        };

        let length = value.as_str().map(length).ok_or_else(|| not_text(key))?;
        if length > limit {
            return Err(Issue::new(
                "response.embed_property_too_long",
                format!("Embed {key} exceeds Discord's {limit}-character limit."),
                at!(path, key),
            ));
        }

        characters += length;
    }

    if let Some(key) = ["timestamp", "type", "url"]
        .into_iter()
        .find(|key| embed.get(*key).is_some_and(|value| !value.is_string()))
    {
        return Err(not_text(key));
    }

    if embed
        .get("color")
        .is_some_and(|color| !is_integer(color, 0, 0xff_ffff))
    {
        return Err(Issue::new(
            "response.invalid_embed_color",
            "Embed color must be an integer between 0 and 16,777,215.",
            at!(path, "color"),
        ));
    }

    if let Some(author) = embed.get("author") {
        let code = "response.invalid_embed_author";
        let Value::Object(author) = author else {
            return Err(Issue::new(
                code,
                "An embed author must be an object.",
                at!(path, "author"),
            ));
        };

        characters += limited(author.get("name"), MAX_NAME).ok_or_else(|| {
            Issue::new(
                code,
                "An embed author requires a name no longer than 256 characters.",
                at!(path, "author", "name"),
            )
        })?;

        if let Some(key) = ["icon_url", "url"]
            .into_iter()
            .find(|key| author.get(*key).is_some_and(|value| !value.is_string()))
        {
            return Err(Issue::new(
                code,
                format!("Embed author {key} must be a string."),
                at!(path, "author", key),
            ));
        }
    }

    if let Some(footer) = embed.get("footer") {
        let code = "response.invalid_embed_footer";
        let Value::Object(footer) = footer else {
            return Err(Issue::new(
                code,
                "An embed footer must be an object.",
                at!(path, "footer"),
            ));
        };

        characters += limited(footer.get("text"), MAX_FOOTER).ok_or_else(|| {
            Issue::new(
                code,
                "An embed footer requires text no longer than 2,048 characters.",
                at!(path, "footer", "text"),
            )
        })?;

        if footer
            .get("icon_url")
            .is_some_and(|value| !value.is_string())
        {
            return Err(Issue::new(
                code,
                "Embed footer icon_url must be a string.",
                at!(path, "footer", "icon_url"),
            ));
        }
    }

    if let Some(key) = ["image", "thumbnail", "video"].into_iter().find(|key| {
        embed
            .get(*key)
            .is_some_and(|media| !has_text(media.get("url")))
    }) {
        return Err(Issue::new(
            "response.invalid_embed_media",
            format!("Embed {key} requires a non-empty URL."),
            at!(path, key, "url"),
        ));
    }

    if let Some(fields) = embed.get("fields") {
        let Some(fields) = fields.as_array().filter(|fields| fields.len() <= 25) else {
            return Err(Issue::new(
                "response.invalid_embed_fields",
                "An embed must contain no more than 25 fields.",
                at!(path, "fields"),
            ));
        };

        for (index, field) in fields.iter().enumerate() {
            characters += check_field(field, &at!(path, "fields", index))?;
        }
    }

    Ok(characters)
}

fn check_field(field: &Value, path: &[PathPart]) -> Result<usize, Issue> {
    let code = "response.invalid_embed_field";

    // Cleaning up already removed fields that aren't objects.
    let (Some(name), Some(value)) = (
        limited(field.get("name"), MAX_NAME),
        limited(field.get("value"), MAX_FIELD_VALUE),
    ) else {
        return Err(Issue::new(
            code,
            "Embed field names must fit 256 characters and values must fit 1,024 characters.",
            path.to_vec(),
        ));
    };
    if field
        .get("inline")
        .is_some_and(|inline| !inline.is_boolean())
    {
        return Err(Issue::new(
            code,
            "Embed field inline must be a boolean.",
            at!(path, "inline"),
        ));
    }

    Ok(name + value)
}

/// The length of text that fits its limit.
fn limited(value: Option<&Value>, limit: usize) -> Option<usize> {
    value
        .and_then(Value::as_str)
        .map(length)
        .filter(|length| *length <= limit)
}

pub(crate) fn is_integer(value: &Value, minimum: i64, maximum: i64) -> bool {
    value.as_f64().is_some_and(|number| {
        number.fract() == 0.0 && number >= minimum as f64 && number <= maximum as f64
    })
}

// Checks a message's components: where each may go, its fields, and how many fit.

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
pub(crate) fn check_components(body: &Object) -> Result<(), Issue> {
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
