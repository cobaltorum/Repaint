use std::sync::Arc;

use serde_json::{Value, json};
use twilight_model::{guild::Permissions, id::Id};

use crate::lib::cache::*;

const GUILD: u64 = 400_000_000_000_000_001;
const EVERYONE: Permissions = Permissions::VIEW_CHANNEL.union(Permissions::SEND_MESSAGES);

fn apply(cache: &Cache, kind: &str, data: Value) -> Change {
    cache.apply(kind, &data.to_string()).unwrap()
}

fn role(id: u64, permissions: u64) -> Value {
    json!({
        "id": id.to_string(), "name": format!("role {id}"), "position": 1, "hoist": false,
        "permissions": permissions.to_string(), "managed": false, "mentionable": false,
        "colors": { "primary_color": 5, "secondary_color": null, "tertiary_color": null },
        "color": 5, "flags": 0
    })
}

fn user(id: u64, name: &str) -> Value {
    json!({
        "id": id.to_string(), "username": name, "global_name": null, "avatar": null,
        "discriminator": "0", "primary_guild": null
    })
}

fn thread(id: u64, parent: u64, is_archived: bool) -> Value {
    json!({
        "id": id.to_string(), "type": 11, "guild_id": GUILD.to_string(), "name": "a thread",
        "parent_id": parent.to_string(), "owner_id": "7",
        "thread_metadata": {
            "archived": is_archived, "archive_timestamp": "2026-12-20T00:00:00+00:00",
            "auto_archive_duration": 60, "locked": false
        }
    })
}

fn guild() -> Value {
    json!({
        "id": GUILD.to_string(), "name": "A server", "icon": null, "owner_id": "1",
        "premium_tier": 2, "emojis": [{ "id": "60", "name": "wave", "animated": true }],
        "roles": [role(GUILD, EVERYONE.bits()), role(30, Permissions::BAN_MEMBERS.bits())],
        "channels": [{
            "id": "20", "type": 0, "name": "general", "position": 0, "parent_id": null,
            "topic": null, "nsfw": false, "rate_limit_per_user": 5,
            "permission_overwrites": [
                { "id": GUILD.to_string(), "type": 0, "allow": "0", "deny": "2048" },
                { "id": "30", "type": 0, "allow": "9007199254740992", "deny": "0" },
                { "id": "8", "type": 1, "allow": "2048", "deny": "1024" }
            ]
        }],
        "threads": [thread(21, 20, false)],
        "members": [
            { "user": user(7, "seven"), "roles": ["30"], "nick": "Sev", "avatar": null,
              "joined_at": "2026-01-02T03:04:05.678000+00:00", "flags": 0 },
            { "user": user(99, "repaint"), "roles": [], "joined_at": "2026-01-01T00:00:00+00:00" }
        ],
        "presences": [], "voice_states": [], "large": true
    })
}

fn known() -> Cache {
    let cache = Cache::new();
    apply(
        &cache,
        "READY",
        json!({ "user": user(99, "repaint"), "application": { "id": "98", "flags": 1 } }),
    );
    apply(&cache, "GUILD_CREATE", guild());
    cache
}

fn id<Marker>(id: u64) -> Id<Marker> {
    Id::new(id)
}

#[test]
fn remembers_a_new_server() {
    let cache = known();
    let member = cache.member(id(GUILD), id(7)).unwrap();

    assert_eq!(
        cache.counts(),
        Counts {
            guilds: 1,
            channels: 2,
            roles: 2,
            members: 2,
            users: 2
        }
    );
    assert_eq!(cache.guild(id(GUILD)).unwrap().premium_tier, 2);
    assert_eq!(member.display_name(), "Sev");
    assert_eq!(member.joined_at.unwrap().as_micros(), 1_767_323_045_678_000);
    assert_eq!(cache.me().unwrap().application_id, id(98));
    assert!(cache.channel(id(GUILD), id(21)).unwrap().is_thread());
}

#[test]
fn says_what_changed() {
    let cache = known();
    let Change::Role(changed) = apply(
        &cache,
        "GUILD_ROLE_UPDATE",
        json!({ "guild_id": GUILD.to_string(), "role": role(30, 0) }),
    ) else {
        panic!("a role changed");
    };

    assert_eq!(
        changed.before.unwrap().permissions,
        Permissions::BAN_MEMBERS
    );
    assert_eq!(changed.after, cache.role(id(GUILD), id(30)));

    let Change::Channel(changed) = apply(
        &cache,
        "CHANNEL_DELETE",
        json!({ "id": "20", "type": 0, "guild_id": GUILD.to_string() }),
    ) else {
        panic!("a channel is gone");
    };

    assert_eq!(changed.before.unwrap().name.as_deref(), Some("general"));
    assert_eq!(changed.after, None);
    assert_eq!(cache.channel(id(GUILD), id(20)), None);
}

#[test]
fn keeps_what_a_member_update_leaves_out() {
    let cache = known();
    let update = |id: u64, more: Value| {
        let mut data = json!({ "guild_id": GUILD.to_string(), "user": user(id, "renamed") });
        data.as_object_mut()
            .unwrap()
            .extend(more.as_object().unwrap().clone());
        match apply(&cache, "GUILD_MEMBER_UPDATE", data) {
            Change::Member(changed) => (changed.before, changed.after.unwrap()),
            other => panic!("{other:?}"),
        }
    };

    let (before, after) = update(7, json!({ "roles": [] }));
    assert_eq!(&*before.unwrap().user.username, "seven");
    assert_eq!(&*after.user.username, "renamed");
    assert_eq!(after.nick.as_deref(), Some("Sev"));
    assert!(after.roles.is_empty());

    // Null isn't the same as left out.
    let (_, after) = update(7, json!({ "roles": [], "nick": null }));
    assert_eq!(after.display_name(), "renamed");

    // Someone who wasn't known has no before, and isn't remembered as a member for it.
    let (before, after) = update(8, json!({ "roles": ["30"] }));
    assert_eq!(before, None);
    assert_eq!(after.id(), id(8));
    assert_eq!(cache.member(id(GUILD), id(8)), None);
    assert!(cache.user(id(8)).is_some());
}

#[test]
fn remembers_who_writes_messages() {
    let cache = known();
    let message = |author: u64| {
        json!({
            "id": "1", "guild_id": GUILD.to_string(), "channel_id": "20", "content": "hi",
            "author": user(author, "writer"), "member": { "roles": ["30"] },
            "mentions": [user(12, "mentioned")]
        })
    };

    apply(&cache, "MESSAGE_CREATE", message(11));
    apply(&cache, "MESSAGE_CREATE", message(7));

    assert_eq!(cache.member(id(GUILD), id(11)).unwrap().roles.len(), 1);
    assert_eq!(&*cache.user(id(12)).unwrap().username, "mentioned");
    assert_eq!(
        cache.member(id(GUILD), id(7)).unwrap().nick.as_deref(),
        Some("Sev")
    );
}

#[test]
fn drops_only_active_threads_that_a_sync_leaves_out() {
    let cache = known();
    apply(&cache, "THREAD_CREATE", thread(22, 20, true));
    apply(&cache, "THREAD_CREATE", thread(23, 40, false));
    apply(
        &cache,
        "THREAD_LIST_SYNC",
        json!({
            "guild_id": GUILD.to_string(), "channel_ids": ["20"], "members": [],
            "threads": [thread(24, 20, false)]
        }),
    );

    let has = |thread: u64| cache.channel(id(GUILD), id(thread)).is_some();
    assert_eq!(
        [20, 21, 22, 23, 24].map(has),
        [true, false, true, true, true]
    );
}

#[test]
fn works_out_permissions_like_discord() {
    let cache = known();
    let mut member = (*cache.member(id(GUILD), id(7)).unwrap()).clone();
    let in_channel = |member: &Member, channel: u64| {
        cache
            .channel_permissions(id(GUILD), id(channel), member)
            .unwrap()
    };

    // A permission that Twilight doesn't know.
    let unknown = Permissions::from_bits_retain(1 << 53);

    assert_eq!(
        cache.permissions(id(GUILD), &member),
        EVERYONE | Permissions::BAN_MEMBERS
    );
    let expected = Permissions::VIEW_CHANNEL | Permissions::BAN_MEMBERS | unknown;
    assert_eq!(in_channel(&member, 20), expected);
    assert_eq!(in_channel(&member, 21), expected);
    assert_eq!(cache.channel_permissions(id(GUILD), id(404), &member), None);

    member.communication_disabled_until = Some("2100-01-01T00:00:00+00:00".parse().unwrap());
    assert_eq!(in_channel(&member, 20), Permissions::VIEW_CHANNEL);

    // A member's own permissions in a channel come last.
    member.communication_disabled_until = None;
    member.user = Arc::new(serde_json::from_value(user(8, "eight")).unwrap());
    assert_eq!(
        in_channel(&member, 20),
        Permissions::SEND_MESSAGES | Permissions::BAN_MEMBERS | unknown
    );

    // The owner can do anything.
    member.user = Arc::new(serde_json::from_value(user(1, "owner")).unwrap());
    assert!(in_channel(&member, 20).contains(Permissions::all()));
}

#[test]
fn forgets_people_but_not_the_bot() {
    let cache = known();
    cache.forget_unused();
    assert_eq!(cache.counts().members, 2);

    cache.forget_unused_since(Some(cache.now()));
    assert_eq!(cache.member(id(GUILD), id(7)), None);
    assert!(cache.member(id(GUILD), id(99)).is_some());
    assert_eq!(cache.user(id(7)), None);

    let used = (0..MAX_PEOPLE as u64 + 3).rev().collect();
    assert_eq!(oldest_to_keep(used), Some(2));
    assert_eq!(oldest_to_keep(vec![1; MAX_PEOPLE]), None);
}

#[test]
fn comes_back_the_same_from_a_save() {
    let cache = known();
    let raw = rmp_serde::to_vec(&cache.capture(0, 1)).unwrap();
    let restored = Cache::new();
    restored.restore(rmp_serde::from_slice(&raw).unwrap(), 0, 1);

    assert_eq!(restored.counts(), cache.counts());
    assert_eq!(restored.me(), cache.me());
    assert_eq!(restored.guild(id(GUILD)), cache.guild(id(GUILD)));

    for channel in cache.channels(id(GUILD)) {
        assert_eq!(restored.channel(id(GUILD), channel.id), Some(channel));
    }

    for role in cache.roles(id(GUILD)) {
        assert_eq!(restored.role(id(GUILD), role.id), Some(role));
    }

    assert_eq!(
        restored.member(id(GUILD), id(7)),
        cache.member(id(GUILD), id(7))
    );

    // Only the shard's own servers are part of it.
    assert!(crate::lib::cache::update::is_on_shard(id(GUILD), 0, 1));
    let shard = (0..4).filter(|shard| crate::lib::cache::update::is_on_shard(id(GUILD), *shard, 4));
    assert_eq!(shard.count(), 1);
}
