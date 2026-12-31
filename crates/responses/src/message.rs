//! Checks a rendered message against Discord's limits and turns its actions into custom IDs.

use repaint_text::{length, trim};
use serde::Serialize;
use serde_json::Value;

use crate::actions::{ACTION_BUTTON_PREFIX, ACTION_SELECT_PREFIX, Action, find_action};
use crate::shorten::{is_longer, truncate};
use crate::{Object, PathPart, at, components};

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
        Some(10.0) => fit(component, "content", components::MAX_TEXT),
        Some(2.0) => fit(component, "label", components::MAX_LABEL),
        Some(3.0..=8.0) => fit(component, "placeholder", components::MAX_PLACEHOLDER),
        _ => false,
    };

    for option in objects(component.get_mut("options")) {
        shortened |= fit(option, "label", components::MAX_OPTION);
        shortened |= fit(option, "description", components::MAX_OPTION);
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

    components::check(body)?;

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
