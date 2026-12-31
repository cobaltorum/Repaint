use repaint_responses::Object;
use serde::{Serialize, de::IgnoredAny};
use serde_json::{Value, json};
use twilight_http_ratelimiting::Method;

use super::{Discord, DiscordError, File, Request, SentMessage};
use crate::{handling::Interaction, ids::MessageId};

/// Shows a message only to whoever ran the command.
pub const EPHEMERAL: u64 = 1 << 6;

/// How an interaction can be answered.
#[derive(Clone, Copy)]
enum Callback {
    Reply = 4,
    DeferReply = 5,
    DeferUpdate = 6,
    Update = 7,
    Suggest = 8,
    Modal = 9,
}

impl Discord {
    /// Answers an interaction with a message.
    pub async fn reply(
        &self,
        interaction: &Interaction,
        body: &Object,
        files: &[File],
    ) -> Result<(), DiscordError> {
        self.answer(interaction, Callback::Reply, body, files).await
    }

    /// Says that a message will follow.
    pub async fn defer_reply(
        &self,
        interaction: &Interaction,
        is_ephemeral: bool,
    ) -> Result<(), DiscordError> {
        let body = if is_ephemeral {
            json!({ "flags": EPHEMERAL })
        } else {
            json!({})
        };
        self.answer(interaction, Callback::DeferReply, &body, &[])
            .await
    }

    /// Says that the message a button or menu is on may change later, or stay.
    pub async fn defer_update(&self, interaction: &Interaction) -> Result<(), DiscordError> {
        self.answer(interaction, Callback::DeferUpdate, &json!({}), &[])
            .await
    }

    /// Changes the message a button or menu is on.
    pub async fn update_message(
        &self,
        interaction: &Interaction,
        body: &Object,
    ) -> Result<(), DiscordError> {
        self.answer(interaction, Callback::Update, body, &[]).await
    }

    pub async fn show_modal(
        &self,
        interaction: &Interaction,
        modal: &Value,
    ) -> Result<(), DiscordError> {
        self.answer(interaction, Callback::Modal, modal, &[]).await
    }

    /// Suggests values for the option someone is typing.
    pub async fn suggest(
        &self,
        interaction: &Interaction,
        choices: &[Value],
    ) -> Result<(), DiscordError> {
        let body = json!({ "choices": choices });
        self.answer(interaction, Callback::Suggest, &body, &[])
            .await
    }

    /// Fills in the reply that was deferred, or replaces the one that was sent.
    pub async fn edit_reply(
        &self,
        interaction: &Interaction,
        body: &Object,
        files: &[File],
    ) -> Result<SentMessage, DiscordError> {
        let path = original(interaction);
        let request = Request::new(Method::Patch, path).json(body)?;
        self.send(request.files(files)).await
    }

    /// Changes one of an interaction's messages, after the interaction itself is gone.
    ///
    /// # Arguments
    ///
    /// * `message` - The message's ID, or `@original` for the first.
    pub async fn edit_with_token(
        &self,
        application_id: &str,
        token: &str,
        message: &str,
        body: &Object,
    ) -> Result<SentMessage, DiscordError> {
        let path = format!("webhooks/{application_id}/{token}/messages/{message}");
        self.send(Request::new(Method::Patch, path).json(body)?)
            .await
    }

    pub async fn delete_reply(&self, interaction: &Interaction) -> Result<(), DiscordError> {
        let request = Request::new(Method::Delete, original(interaction));
        self.send::<IgnoredAny>(request).await.map(drop)
    }

    /// Deletes a message that was sent after the reply.
    pub async fn delete_follow_up(
        &self,
        interaction: &Interaction,
        message_id: MessageId,
    ) -> Result<(), DiscordError> {
        let (id, token) = (interaction.application_id, interaction.token());
        let path = format!("webhooks/{id}/{token}/messages/{message_id}");
        let request = Request::new(Method::Delete, path);
        self.send::<IgnoredAny>(request).await.map(drop)
    }

    /// Sends another message after the reply.
    pub async fn follow_up(
        &self,
        interaction: &Interaction,
        body: &Object,
        files: &[File],
    ) -> Result<SentMessage, DiscordError> {
        let (id, token) = (interaction.application_id, interaction.token());
        let request = Request::new(Method::Post, format!("webhooks/{id}/{token}")).json(body)?;
        self.send(request.files(files)).await
    }

    async fn answer(
        &self,
        interaction: &Interaction,
        callback: Callback,
        data: &impl Serialize,
        files: &[File],
    ) -> Result<(), DiscordError> {
        #[derive(Serialize)]
        struct Answer<'a, Data> {
            #[serde(rename = "type")]
            kind: u8,
            data: &'a Data,
        }

        let (id, token) = (interaction.id, interaction.token());
        let answer = Answer {
            kind: callback as u8,
            data,
        };
        let path = format!("interactions/{id}/{token}/callback?with_response=false");
        let request = Request::new(Method::Post, path).json(&answer)?;
        self.send::<IgnoredAny>(request.files(files)).await?;
        interaction.mark_answered();
        Ok(())
    }
}

fn original(interaction: &Interaction) -> String {
    let (id, token) = (interaction.application_id, interaction.token());
    format!("webhooks/{id}/{token}/messages/@original")
}
