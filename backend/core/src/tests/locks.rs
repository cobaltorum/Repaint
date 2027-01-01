use std::sync::Arc;

use jiff::{Timestamp, ToSpan};
use serde_json::{Value, json};

use super::{CHANNEL, GUILD, MODERATORS, Scene, message, save_settings, scene};
use crate::{
    app::App,
    lib::locks::{queries, *},
};

const SEND: u64 = 1 << 11;
const REACT: u64 = 1 << 6;

fn overwrite(id: &str, allow: u64, deny: u64) -> Value {
    json!({ "id": id, "type": 0, "allow": allow.to_string(), "deny": deny.to_string() })
}

/// Has Discord accept a change of the channel's permissions, and gets what was asked.
async fn types(scene: &Scene, text: &str, answer: &[Value]) -> Vec<Value> {
    let edit = format!("PATCH channels/{CHANNEL}");
    let channel = json!({
        "id": CHANNEL, "guild_id": GUILD, "type": 0, "name": "general",
        "permission_overwrites": answer,
    });
    scene.discord.answer_instead(&edit, 200, channel);
    let typed = message(text, &[MODERATORS]);
    let asked = scene.happens("MESSAGE_CREATE", typed).await;
    let edits = asked.into_iter().filter(|asked| asked.what == edit);

    edits
        .map(|asked| asked.body["permission_overwrites"].clone())
        .collect()
}

/// A server where locks take away sending messages and reacting.
async fn lock_scene(name: &str) -> Scene {
    let scene = scene(name).await;
    let settings = json!({
        "lockdown": {
            "denied_permissions": ["SendMessages", "AddReactions"],
            "lockdown_channels": [CHANNEL, "300000000000000009"],
        },
    });

    save_settings(&scene.app.database, &settings).await;
    let channel = json!({
        "id": CHANNEL, "guild_id": GUILD, "type": 0, "name": "general",
        "permission_overwrites": [overwrite(GUILD, SEND, 1 << 15), overwrite(MODERATORS, SEND, 0)],
    });
    scene.happens("CHANNEL_UPDATE", channel).await;

    scene
}

#[tokio::test]
async fn puts_back_what_a_lock_took() {
    let scene = lock_scene("locks").await;
    let moderators = overwrite(MODERATORS, SEND, 0);
    let locked = overwrite(GUILD, 0, SEND | REACT | 1 << 15);
    let locked = [moderators.clone(), locked];
    let edits = types(&scene, "!lock Paint is wet", &locked).await;
    assert_eq!(edits, [json!(locked)]);

    // Locking again changes nothing, but unlocking restores the permission that was allowed.
    assert!(types(&scene, "!lock", &[]).await.is_empty());
    let before = [moderators, overwrite(GUILD, SEND, 1 << 15)];
    let edits = types(&scene, "!unlock", &before).await;
    assert_eq!(edits, [json!(before)]);
    assert_eq!(types(&scene, "!unlock", &[]).await, [json!(null); 0]);
}

#[tokio::test]
async fn ends_locks_and_lockdowns_on_time() {
    let scene = lock_scene("lock_ends").await;
    let app = &scene.app;
    let guild_id = GUILD.parse().unwrap();
    let channel_id = CHANNEL.parse().unwrap();

    let locked = [overwrite(GUILD, 0, SEND | REACT)];
    types(&scene, "!lock 30m", &locked).await;
    end_locks(app).await.unwrap();
    assert!(scene.discord.asked().is_empty());

    let past = Timestamp::now() - 1.minute();

    let due = async |app: &Arc<App>| {
        let mut connection = app.database.get().await.unwrap();
        let guilds = [GUILD.to_owned()];
        let locks = queries::due(&mut connection, &guilds, 10).await.unwrap();
        let lockdowns = queries::due_lockdowns(&mut connection, &guilds).await;
        (locks.len(), lockdowns.unwrap().len())
    };

    app.set_lock_end(guild_id, channel_id, Some(past))
        .await
        .unwrap();
    assert_eq!(due(app).await, (1, 0));
    end_locks(app).await.unwrap();
    let asked = scene.discord.asked();
    assert!(asked.iter().any(|asked| asked.what.starts_with("PATCH")));
    assert_eq!(due(app).await, (0, 0));

    // One of the lockdown's channels doesn't exist, which doesn't stop the other.
    let open = [overwrite(GUILD, SEND, 0)];
    let channel = json!({
        "id": CHANNEL, "guild_id": GUILD, "type": 0, "name": "general",
        "permission_overwrites": open,
    });
    scene.happens("CHANNEL_UPDATE", channel).await;
    let typed = message("!lockdown start 2h Raid", &[MODERATORS]);
    let refused = scene.happens("MESSAGE_CREATE", typed.clone()).await;
    assert!(refused.iter().all(|asked| !asked.what.starts_with("PATCH")));

    let mut typed = typed;
    typed["author"]["id"] = json!("5");
    let asked = scene.happens("MESSAGE_CREATE", typed).await;
    assert!(asked.iter().any(|asked| asked.what.starts_with("PATCH")));
    assert!(asked.last().unwrap().raw.contains("300000000000000009"));

    let mut connection = app.database.get().await.unwrap();
    let ended = queries::set_lockdown_end(&mut connection, guild_id, channel_id, past);
    ended.await.unwrap();
    drop(connection);

    assert_eq!(due(app).await, (0, 1));
    end_lockdowns(app).await.unwrap();
    assert_eq!(due(app).await, (0, 0));
}
