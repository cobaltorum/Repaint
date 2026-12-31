//! Values that commands keep for a server or its members.

use repaint_config::custom_commands::{
    Leaderboard, Order, Plan, Remember, StoreOperation, StoredScope, StoredValue,
};
use repaint_config::expressions::to_text;
use repaint_text::format_number;
use serde_json::{Value, json};

use super::{
    queries,
    run::{End, Run},
};
use crate::ids::UserId;

/// The most values a server can keep.
const MAX_STORED: i64 = 5_000;

/// Whose values the server's own are saved as.
const SERVER: &str = "server";

impl Run<'_> {
    fn scope(&self, plan: &Plan, scope: StoredScope) -> Result<String, End> {
        match scope {
            StoredScope::Server => Ok(SERVER.to_owned()),
            StoredScope::Member => {
                let id: UserId = self.id(plan, "user", "member")?;
                Ok(id.to_string())
            }
        }
    }

    pub(super) async fn recall(&mut self, plan: &Plan, step: &StoredValue) -> Result<(), End> {
        let scope = self.scope(plan, step.scope)?;
        let key = self.text(plan, "key")?;
        let mut connection = self.start.app.database.get().await?;
        let guild_id = self.start.settings.id;
        let value = queries::value(&mut connection, guild_id, &scope, &key).await?;
        drop(connection);
        self.set(
            plan,
            [("found", json!(value.is_some())), ("value", json!(value))],
        );
        Ok(())
    }

    pub(super) async fn forget(&mut self, plan: &Plan, step: &StoredValue) -> Result<(), End> {
        let scope = self.scope(plan, step.scope)?;
        let key = self.text(plan, "key")?;
        let mut connection = self.start.app.database.get().await?;
        let guild_id = self.start.settings.id;
        queries::forget_value(&mut connection, guild_id, &scope, &key).await?;
        Ok(())
    }

    pub(super) async fn remember(&mut self, plan: &Plan, step: &Remember) -> Result<(), End> {
        let scope = self.scope(plan, step.scope)?;
        let key = self.text(plan, "key")?;
        let value = self.evaluate(plan, "value")?;
        let guild_id = self.start.settings.id;
        let mut connection = self.start.app.database.get().await?;
        let connection = &mut connection;
        let known = queries::value(connection, guild_id, &scope, &key).await?;
        if known.is_none() && queries::count_values(connection, guild_id).await? >= MAX_STORED {
            return Err(End::errored(format!(
                "This server already stores {MAX_STORED} values. Forget some first."
            )));
        }
        match step.operation {
            StoreOperation::Add => {
                let amount = format_number(value.as_f64().unwrap_or_default());
                queries::add_to_value(connection, guild_id, &scope, &key, &amount).await?;
            }
            StoreOperation::Set => {
                let text = to_text(&value);
                queries::set_value(connection, guild_id, &scope, &key, &text).await?;
            }
        }
        Ok(())
    }

    pub(super) async fn rank(&mut self, plan: &Plan, step: &Leaderboard) -> Result<(), End> {
        let key = self.text(plan, "key")?;
        let mut connection = self.start.app.database.get().await?;
        let is_highest = step.order == Order::Highest;
        let guild_id = self.start.settings.id;
        let rows = queries::ranked(&mut connection, guild_id, &key, is_highest, step.limit).await?;
        drop(connection);
        let rows = rows.into_iter().enumerate();
        let entries: Vec<Value> = rows
            .map(|(index, row)| {
                json!({
                    "rank": index + 1,
                    "user_id": row.scope_id,
                    "user_mention": format!("<@{}>", row.scope_id),
                    "value": row.value,
                })
            })
            .collect();
        self.set(
            plan,
            [("count", json!(entries.len())), ("entries", json!(entries))],
        );
        Ok(())
    }
}
