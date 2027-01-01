//! The dashboard's API and the Plugin API, called over HTTP the way the dashboard and apps do.

use std::{net::SocketAddr, sync::Arc, time::Duration};

use diesel::{QueryableByName, sql_query, sql_types::BigInt};
use diesel_async::{RunQueryDsl, SimpleAsyncConnection};
use jiff::{SignedDuration, Timestamp};
use repaint_config::detection::{Source, Subject, SubjectKind};
use reqwest::{Client, Method, Url};
use serde_json::{Value, json};
use tokio::{net::TcpListener, sync::watch, time::sleep};

use super::{CHANNEL, DEVELOPER, GUILD, MODERATORS, Scene, TARGET, change_settings, scene};
use crate::{
    app::App,
    lib::{
        dashboard,
        detection::{NewSignal, Observation, Producer},
        plugins::{self, Issued, KeyScope},
        settings::GuildSettings,
    },
};

const MODERATOR: &str = "400000000000000001";
const OWNER: &str = "5";
const KIND: &str = "repaint.content.custom.insults";
const APP: &str = "own.watcher";
const CHEATING: &str = "own.watcher.cheating";

#[derive(QueryableByName)]
struct Number {
    #[diesel(sql_type = BigInt)]
    number: i64,
}

/// An API that runs, and what's behind it.
struct Site {
    scene: Scene,
    client: Client,
    address: SocketAddr,
    _stop: watch::Sender<bool>,
}

/// A status and a body.
type Answer = (u16, Value);

impl Site {
    async fn start(name: &str, is_dashboard: bool) -> Self {
        let scene = scene(name).await;
        let listener = TcpListener::bind("127.0.0.1:0").await.unwrap();
        let address = listener.local_addr().unwrap();
        let (stop, stopping) = watch::channel(false);
        let app = Arc::clone(&scene.app);
        if is_dashboard {
            tokio::spawn(dashboard::serve_on(app, listener, stopping));
        } else {
            tokio::spawn(plugins::serve_on(app, listener, stopping));
        }

        let site = Self {
            scene,
            client: Client::new(),
            address,
            _stop: stop,
        };

        site.set(json!([])).await;
        site.join(OWNER, &[]);
        site.join(MODERATOR, &[MODERATORS]);

        site
    }

    fn app(&self) -> &Arc<App> {
        &self.scene.app
    }

    /// Lets the moderators' role use the moderation pages, and turns AI Auto Moderation on.
    async fn set(&self, apps: Value) {
        change_settings(self.app(), |data| {
            data["dashboard"] = json!({ "moderation_roles": [MODERATORS] });
            data["detection"] = json!({
                "enabled": true, "reviewer_roles": [MODERATORS],
                "content_analysis": { "custom_signals": [
                    { "id": "insults", "name": "Insults", "instructions": "Look for insults." },
                ] },
                "plugins": { "apps": apps },
                "flows": [{
                    "id": "main", "name": "Main", "listens": { "sources": ["Content", "Plugin"] },
                    "levels": [{
                        "min_score": 100, "review": "manual",
                        "steps": [{ "type": "Infraction", "action": "Warn" }],
                    }],
                }],
            });
        })
        .await;
    }

    async fn settings(&self) -> Arc<GuildSettings> {
        let id = GUILD.parse().unwrap();
        self.app().settings.guild(id).await.unwrap()
    }

    /// Gives a member these roles, in the cache and in Discord's answers.
    fn join(&self, id: &str, roles: &[&str]) {
        let member = json!({
            "guild_id": GUILD, "user": { "id": id, "username": format!("user{id}") },
            "roles": roles,
        });
        let cache = &self.app().cache;
        cache
            .apply("GUILD_MEMBER_ADD", &member.to_string())
            .unwrap();
        let what = format!("GET guilds/{GUILD}/members/{id}");
        self.scene.discord.answer_instead(&what, 200, member);
    }

    async fn send(
        &self,
        (method, path): (&str, &str),
        headers: &[(&str, &str)],
        body: String,
    ) -> Answer {
        let url = format!("http://{}{path}", self.address);
        let method: Method = method.parse().unwrap();
        let mut request = self.client.request(method, url).body(body);
        for (name, value) in headers {
            request = request.header(*name, *value);
        }

        let answer = request.send().await.unwrap();
        let status = answer.status().as_u16();

        (status, answer.json().await.unwrap())
    }

    /// Asks the dashboard's API something for a user.
    async fn ask(&self, user: &str, call: (&str, &str), input: Value) -> Answer {
        let token = format!("Bearer {}", "7".repeat(32));
        let headers = [("authorization", &*token), ("x-repaint-user", user)];
        if call.0 != "GET" {
            return self.send(call, &headers, input.to_string()).await;
        }

        let mut url = Url::parse("http://core").unwrap().join(call.1).unwrap();
        url.query_pairs_mut()
            .append_pair("input", &input.to_string());
        let path = format!("{}?{}", url.path(), url.query().unwrap());

        self.send(("GET", &path), &headers, String::new()).await
    }

    /// The same about the server, for something that works.
    async fn get(&self, user: &str, (method, path): (&str, &str), input: Value) -> Value {
        let path = format!("/guilds/{GUILD}/{path}");
        let (status, body) = self.ask(user, (method, &path), input).await;
        assert_eq!(status, 200, "{method} {path}: {body}");
        body
    }

    /// The same for something that's refused.
    async fn refusal(&self, user: &str, (method, path): (&str, &str), input: Value) -> String {
        let path = format!("/guilds/{GUILD}/{path}");
        let (status, body) = self.ask(user, (method, &path), input).await;
        assert_eq!(status, 422, "{method} {path}: {body}");
        assert_eq!(body["code"], "REJECTED");
        body["message"].as_str().unwrap().to_owned()
    }

    /// Calls the Plugin API.
    async fn plug(&self, key: &str, call: (&str, &str), body: Value) -> Answer {
        let key = format!("Bearer {key}");
        let headers = [
            ("authorization", &*key),
            ("content-type", "application/json"),
        ];
        self.send(call, &headers, body.to_string()).await
    }

    async fn run(&self, sql: &str) {
        let mut connection = self.app().database.get().await.unwrap();
        connection.batch_execute(sql).await.unwrap();
    }

    async fn count(&self, from: &str) -> i64 {
        let mut connection = self.app().database.get().await.unwrap();
        let sql = format!("SELECT count(*) AS number FROM {from}");
        let found: Number = sql_query(sql).get_result(&mut connection).await.unwrap();
        found.number
    }

    async fn finish(&self) {
        self.app().tasks.close();
        self.app().tasks.wait().await;
        self.app().tasks.reopen();
        self.app().audit.flush().await;
    }

    /// Opens a case about a member's message.
    async fn open(&self, message_id: &str, channel_id: &str, evidence: Value) -> i32 {
        let subject = Subject {
            kind: SubjectKind::Message,
            id: message_id.to_owned(),
            member_id: Some(TARGET.to_owned()),
        };
        let signal = NewSignal {
            channel_id: Some(channel_id.to_owned()),
            content: Some(json!({ "text": "a secret insult" })),
            evidence,
            ..NewSignal::new(KIND, subject, 0.9)
        };

        let observation = Observation {
            signals: vec![signal],
            ..Observation::default()
        };
        let settings = self.settings().await;
        let producer = Producer::Own(Source::Content);
        let done = self
            .app()
            .store_observation(&settings, &producer, &observation, &[]);

        done.await.unwrap().cases[0].case_id
    }

    async fn issue(&self, kinds: &[&str], requests_per_minute: Option<i32>) -> Issued {
        let scope = KeyScope {
            name: "Main".to_owned(),
            kinds: kinds.iter().map(ToString::to_string).collect(),
            requests_per_minute,
        };
        let guild_id = GUILD.parse().unwrap();
        let owner = MODERATOR.parse().unwrap();
        let issued = self.app().create_plugin_key(guild_id, APP, &scope, owner);

        issued.await.unwrap()
    }

    /// Makes a key, and gets its ID too.
    async fn key(&self, kinds: &[&str], requests_per_minute: Option<i32>) -> (String, String) {
        match self.issue(kinds, requests_per_minute).await {
            Issued::Key { id, key } => (id, key),
            other => panic!("{other:?}"),
        }
    }
}

fn search(view: &str) -> Value {
    json!({ "query": { "view": view, "sort": "newest", "page": 1 } })
}

#[tokio::test]
async fn the_dashboard_lets_in_whom_it_should() {
    let site = Site::start("dashboard_access", true).await;
    let guilds = ("POST", "/guilds");

    let wrong = format!("Bearer {}", "8".repeat(32));
    for headers in [&[("authorization", &*wrong)][..], &[]] {
        let (status, _) = site.send(guilds, headers, "{}".to_owned()).await;
        assert_eq!(status, 401);
    }

    let known = json!({ "guildIds": [GUILD, "100000000000000999"] });
    let (_, body) = site.ask(OWNER, guilds, known).await;
    assert_eq!(body, json!([{ "id": GUILD, "available": true }]));

    // What can't be read is refused, as is what isn't there.
    let odd = json!({ "guildIds": "everything" });
    let (status, body) = site.ask(OWNER, guilds, odd).await;
    assert_eq!((status, &body["code"]), (400, &json!("BAD_REQUEST")));
    assert_eq!(site.ask(OWNER, guilds, json!([])).await.0, 400);

    let token = format!("Bearer {}", "7".repeat(32));
    let token = ("authorization", &*token);
    let (status, _) = site.send(guilds, &[token], "{".to_owned()).await;
    assert_eq!(status, 400);
    let (status, _) = site.send(guilds, &[token], "x".repeat(600_000)).await;
    assert_eq!(status, 413);
    let nowhere = ["/nothing", "/guilds", "/guilds/1/config", "/account"];
    for path in nowhere {
        assert_eq!(site.ask(OWNER, ("GET", path), json!({})).await.0, 404);
    }

    let unknown = ("GET", "/guilds/100000000000000999/config");
    let (_, body) = site.ask(OWNER, unknown, json!({})).await;
    assert_eq!(body["message"], "The bot isn't in this server.");

    // The user comes from the header, never from the body.
    let mode = ("POST", "/account/developer-mode");
    let body = json!({ "actor": TARGET });
    let expected = json!({ "isDeveloper": true, "isOn": false });
    assert_eq!(site.ask(DEVELOPER, mode, body).await, (200, expected));
    let body = json!({ "actor": DEVELOPER });
    let expected = json!({ "isDeveloper": false, "isOn": false });
    assert_eq!(site.ask(TARGET, mode, body).await, (200, expected));

    let (status, body) = site.ask(TARGET, mode, json!({ "isOn": true })).await;
    let message = "Only Repaint's developers can use developer mode.";
    assert_eq!((status, &body["message"]), (422, &json!(message)));
    let (status, _) = site.send(mode, &[token], "{}".to_owned()).await;
    assert_eq!(status, 400);

    // Moderators get the moderation pages, and only those.
    let access =
        |body: &Value| ["allowed", "canModerate", "canManageAccess"].map(|it| body[it] == true);
    let found = site.get(MODERATOR, ("GET", "access"), json!({})).await;
    assert_eq!(access(&found), [false, true, false]);

    let found = site.get(OWNER, ("GET", "access"), json!({})).await;
    assert_eq!(access(&found), [true, true, true]);
    let found = site.get(TARGET, ("GET", "access"), json!({})).await;
    assert_eq!(access(&found), [false, false, false]);
    site.get(MODERATOR, ("GET", "cases"), search("queue")).await;

    for call in [
        ("GET", "config"),
        ("PUT", "config"),
        ("GET", "errors"),
        ("GET", "plugins"),
        ("POST", "plugins/own.watcher/keys"),
        ("POST", "flows/test"),
        ("GET", "state"),
    ] {
        let refusal = site.refusal(MODERATOR, call, json!({})).await;
        assert_eq!(refusal, "You do not have access to this server's settings.");
    }

    for call in [
        ("GET", "cases"),
        ("GET", "cases/1/content"),
        ("POST", "cases/1/review"),
        ("GET", "audit-log"),
        ("GET", "members"),
        ("GET", "live"),
    ] {
        let refusal = site.refusal(TARGET, call, json!({})).await;
        assert!(refusal.contains("moderation dashboard"), "{refusal}");
    }

    // A role that was just taken away counts as gone when something is changed.
    let member = format!("GET guilds/{GUILD}/members/{MODERATOR}");
    let without = json!({ "user": { "id": MODERATOR, "username": "grace" }, "roles": [] });
    site.scene.discord.answer_instead(&member, 200, without);
    let verdict = json!({ "verdict": "dismiss" });
    let refusal = site
        .refusal(MODERATOR, ("POST", "cases/1/review"), verdict)
        .await;
    assert!(refusal.contains("moderation dashboard"), "{refusal}");

    // Developers get in while their mode is on.
    site.join(DEVELOPER, &[]);
    site.refusal(DEVELOPER, ("GET", "state"), json!({})).await;
    site.ask(DEVELOPER, mode, json!({ "isOn": true })).await;

    let state = site.get(DEVELOPER, ("GET", "state"), json!({})).await;
    assert_eq!(state["guild"]["name"], "Paints");
    let (_, body) = site.ask(DEVELOPER, mode, json!({ "isOn": false })).await;
    assert_eq!(body["isOn"], false);
    site.refusal(DEVELOPER, ("GET", "state"), json!({})).await;

    // Nothing is done for someone who stopped waiting.
    let headers = [
        token,
        ("x-repaint-user", OWNER),
        ("x-repaint-deadline", "1"),
    ];
    let path = format!("/guilds/{GUILD}/state");
    let (_, body) = site.send(("GET", &path), &headers, String::new()).await;
    assert!(body["message"].as_str().unwrap().contains("expired"));
}

#[tokio::test]
async fn the_dashboard_reviews_cases() {
    let site = Site::start("dashboard_cases", true).await;
    let id = site.open("310000000000000001", CHANNEL, json!({})).await;
    let case = |rest: &str| format!("cases/{id}{rest}");

    let queue = site.get(MODERATOR, ("GET", "cases"), search("queue")).await;
    assert_eq!(
        (&queue["total"], &queue["items"][0]["id"]),
        (&json!(1), &json!(id))
    );
    assert_eq!(queue["items"][0]["subject"]["member"]["username"], "grace");
    assert_eq!(queue["queue"]["cases"], json!({ "open": 1, "limit": 50 }));
    let overview = site.get(MODERATOR, ("GET", "overview"), json!({})).await;
    assert_eq!(overview["waitingTotal"], 1);

    // The text needs a confirmed age, and only then can all of the case be confirmed.
    let page = site.get(MODERATOR, ("GET", &case("")), json!({})).await;
    assert!(!page.to_string().contains("secret insult"));
    let content = ("GET", &*case("/content"));
    let shown = site.get(MODERATOR, content, json!({})).await;
    assert_eq!(shown["status"], "unconfirmed");
    let plan = ("GET", &*case("/review-plan"));
    let planned = site.get(MODERATOR, plan, json!({})).await;
    assert_eq!(planned["confirm"]["kind"], "deletions_only");

    let confirm_age = ("POST", "age-confirmation");
    let old = json!({ "version": 0 });
    site.refusal(MODERATOR, confirm_age, old).await;
    site.get(MODERATOR, confirm_age, json!({ "version": 1 }))
        .await;
    let planned = site.get(MODERATOR, plan, json!({})).await;
    assert_eq!(planned["confirm"]["kind"], "deletions_only");
    let shown = site.get(MODERATOR, content, json!({})).await;
    assert_eq!(shown["signals"][0]["text"], "a secret insult");
    let planned = site.get(MODERATOR, plan, json!({})).await;
    assert_eq!(planned["confirm"]["kind"], "full");
    assert_eq!(planned["confirm"]["runs"].as_array().unwrap().len(), 1);

    // They have to know what confirming does.
    let review = ("POST", &*case("/review"));
    let expecting = |kind: &str| json!({ "verdict": "confirm", "expected": kind });
    let refused = site.get(MODERATOR, review, expecting("deletions_only"));
    assert_eq!(refused.await["done"], false);

    let done = site.get(MODERATOR, review, expecting("full")).await;
    assert_eq!(done["done"], true, "{done}");
    site.finish().await;
    let again = site.get(MODERATOR, review, expecting("full")).await;
    assert_eq!(again["done"], false);
    assert_eq!(site.count(r#""Infraction""#).await, 1);

    let queue = site.get(MODERATOR, ("GET", "cases"), search("queue")).await;
    assert_eq!(queue["total"], 0);
    let history = site.get(MODERATOR, ("GET", "cases"), search("history"));
    assert_eq!(history.await["items"][0]["status"], "Confirmed");
    let filter = json!({ "filter": { "moderatorId": MODERATOR }, "page": 1 });
    let log = site.get(MODERATOR, ("GET", "audit-log"), filter.clone());
    assert!(log.await["total"].as_i64().unwrap() >= 1);

    let export = site.get(MODERATOR, ("GET", "audit-log/export"), filter);
    assert!(export.await.to_string().contains(MODERATOR));
    let figures = site
        .get(MODERATOR, ("GET", "statistics"), json!({ "days": 7 }))
        .await;
    assert_eq!(figures["kinds"][0]["confirmed"], 1, "{figures}");

    // What's withheld is shown to nobody, and what was in a hidden channel not to them.
    let withheld = json!({ "withheld": "sexual_minors" });
    let withheld = site.open("310000000000000002", CHANNEL, withheld).await;
    let hidden = "300000000000000005";
    let channel = json!({
        "id": hidden, "guild_id": GUILD, "type": 0, "name": "staff",
        "permission_overwrites": [{ "id": GUILD, "type": 0, "allow": "0", "deny": "1024" }],
    });
    let cache = &site.app().cache;
    cache.apply("CHANNEL_CREATE", &channel.to_string()).unwrap();

    for (id, why) in [(withheld, "withheld"), (0, "no_access")] {
        let id = match id {
            0 => {
                let dismiss = json!({ "verdict": "dismiss" });
                let path = format!("cases/{withheld}/review");
                site.get(MODERATOR, ("POST", &path), dismiss).await;
                site.finish().await;
                site.open("310000000000000003", hidden, json!({})).await
            }
            id => id,
        };

        let path = format!("cases/{id}/content");
        let shown = site.get(MODERATOR, ("GET", &path), json!({})).await;
        assert!(!shown.to_string().contains("secret insult"), "{shown}");
        assert_eq!(shown["signals"][0]["hidden"], why);
        let path = format!("cases/{id}/review-plan");
        let plan = site.get(MODERATOR, ("GET", &path), json!({})).await;
        assert_eq!(plan["confirm"]["kind"], "deletions_only");
    }

    // The rest of the pages have something to show.
    let about = |section: &str| json!({ "section": section, "page": 1 });
    let path = format!("members/{TARGET}");
    for section in ["cases", "signals", "infractions", "notes", "names", "links"] {
        let page = site.get(OWNER, ("GET", &path), about(section)).await;
        assert_eq!(page["counts"]["cases"], 3, "{page}");
        assert_eq!(page["person"]["id"], TARGET);
    }

    let after = json!({ "second": 0, "minute": 0 });
    let query = json!({ "query": { "page": 1, "after": after } });
    let live = site.get(MODERATOR, ("GET", "live"), query).await;
    assert_eq!(live["feed"]["total"], 3, "{live}");

    let names = json!({ "userIds": [TARGET] });
    let names = site.get(MODERATOR, ("GET", "names"), names).await;
    assert_eq!(names[0]["username"], "grace");
    let input = json!({ "filter": {}, "page": 1 });
    let evidence = site.get(MODERATOR, ("GET", "evidence"), input).await;
    assert_eq!(evidence["total"], 0);

    let draft = serde_json::to_string(&site.settings().await.data.detection).unwrap();
    let test = json!({ "detection": draft });
    let tested = site.get(OWNER, ("POST", "flows/test"), test).await;
    assert_eq!(
        (&tested["status"], &tested["signals"]),
        (&json!("ran"), &json!(3))
    );
    assert_eq!(tested["totals"]["cases"], 1);

    let test = json!({ "detection": "{" });
    let tested = site.get(OWNER, ("POST", "flows/test"), test).await;
    assert_eq!(tested["status"], "invalid");
}

#[tokio::test]
async fn the_dashboard_saves_settings() {
    let site = Site::start("dashboard_settings", true).await;
    let got = site.get(OWNER, ("GET", "config"), json!({})).await;
    assert_eq!(
        got["config"]["dashboard"]["moderation_roles"],
        json!([MODERATORS])
    );
    let revision = &got["revision"];
    let mut config = got["config"].clone();
    config["detection"]["live"]["hot_signals_5m"] = json!(9);
    let save = ("PUT", "config");

    // Nothing that's wrong, or from before someone else saved, is saved.
    let mut wrong = config.clone();
    wrong["detection"]["live"]["hot_signals_5m"] = json!("many");
    let input = json!({ "config": wrong, "revision": revision });
    let refusal = site.refusal(OWNER, save, input).await;
    assert_eq!(refusal, "The supplied configuration is invalid.");

    let input = json!({ "config": config, "revision": revision });
    let saved = site.get(OWNER, save, input.clone()).await;
    assert_ne!(&saved["revision"], revision);
    let live = &site.settings().await.data.detection.live;
    assert_eq!(live.hot_signals_5m, 9);
    let refusal = site.refusal(OWNER, save, input).await;
    assert!(refusal.contains("another session"), "{refusal}");

    // Someone who may only change settings can't decide who else may.
    change_settings(site.app(), |data| {
        data["dashboard"]["roles"] = json!([MODERATORS]);
    })
    .await;
    let got = site.get(MODERATOR, ("GET", "config"), json!({})).await;
    let mut config = got["config"].clone();
    config["dashboard"]["users"] = json!([TARGET]);
    let input = json!({ "config": config, "revision": got["revision"] });
    let refusal = site.refusal(MODERATOR, save, input).await;
    assert!(refusal.contains("Only the server owner"), "{refusal}");

    let errors = site.get(OWNER, ("GET", "errors"), json!({})).await;
    assert!(errors["entries"].is_array());
}

#[tokio::test]
async fn the_dashboard_manages_plugin_keys() {
    let site = Site::start("dashboard_plugins", true).await;
    let make = ("POST", "plugins/own.watcher/keys");
    let wanted = |kinds: Value, rate: Value| json!({ "name": "Main", "kinds": kinds, "requestsPerMinute": rate });
    let refused = site.get(OWNER, make, wanted(json!([]), json!(null))).await;
    assert_eq!(refused["status"], "refused");

    site.set(json!([{ "id": APP, "name": "Watcher" }])).await;

    for odd in [
        wanted(json!(["own.watcher.undeclared"]), json!(null)),
        wanted(json!([]), json!(61)),
    ] {
        assert_eq!(site.get(OWNER, make, odd).await["status"], "refused");
    }

    let issued = site.get(OWNER, make, wanted(json!([]), json!(null))).await;
    let id = &issued["keyId"];
    let key = &issued["key"];
    let listed = site.get(OWNER, ("GET", "plugins"), json!({})).await;
    assert!(listed.to_string().contains(id.as_str().unwrap()));
    let secret = key.as_str().unwrap().rsplit('.').next().unwrap();
    assert!(!listed.to_string().contains(secret));

    let path = format!("plugin-keys/{}", id.as_str().unwrap());
    let overlap = json!({ "overlapHours": 1 });
    let rotate = format!("{path}/rotate");
    let rotated = site.get(OWNER, ("POST", &rotate), overlap.clone()).await;
    assert_eq!(rotated["status"], "issued");
    let again = site.get(OWNER, ("POST", &rotate), overlap).await;
    assert_eq!(again["status"], "refused");

    for is_done in [true, false] {
        let revoked = site.get(OWNER, ("DELETE", &path), json!({})).await;
        assert_eq!(revoked["done"], is_done);
    }
}

fn app_with(kinds: Value) -> Value {
    json!([{ "id": APP, "name": "Watcher", "kinds": kinds }])
}

#[tokio::test]
async fn plugin_keys_work_until_they_should_not() {
    let site = Site::start("plugin_keys", false).await;
    site.set(app_with(json!([]))).await;
    let me = ("GET", "/v1/me");
    let status = async |key: &str| site.plug(key, me, json!({})).await.0;

    let (id, key) = site.key(&[], None).await;
    let (code, body) = site.plug(&key, me, json!({})).await;
    assert_eq!(
        (code, &body["server"], &body["app"]),
        (200, &json!(GUILD), &json!(APP))
    );
    let end = if key.ends_with("aaaa") {
        "bbbb"
    } else {
        "aaaa"
    };
    let forged = format!("{}{end}", &key[..key.len() - 4]);
    let elsewhere = key.replace(GUILD, "100000000000000002");
    for wrong in [&*forged, &*elsewhere, "", "tk1.nonsense"] {
        let (code, body) = site.plug(wrong, me, json!({})).await;
        assert_eq!(
            (code, &body["error"]["code"]),
            (401, &json!("unauthorized"))
        );
    }

    let secret = key.rsplit('.').next().unwrap();
    let saved = format!(r#""PluginKey" it WHERE it::text LIKE '%{secret}%'"#);
    assert_eq!(site.count(&saved).await, 0);

    // A replaced key works until the overlap ends.
    let guild_id = GUILD.parse().unwrap();
    let owner = MODERATOR.parse().unwrap();
    let hour = SignedDuration::from_hours(1);
    let rotated = site.app().rotate_plugin_key(guild_id, &id, hour, owner);
    let Issued::Key { id: next, key: new } = rotated.await.unwrap() else {
        panic!("it wasn't rotated");
    };

    assert_eq!((status(&key).await, status(&new).await), (200, 200));
    site.run(r#"UPDATE "PluginKey" SET expires_at = expires_at - interval '2 hours'"#)
        .await;
    assert_eq!((status(&key).await, status(&new).await), (401, 200));

    // A revoked one stops at once, and the server hears that it's still used.
    let app = site.app();
    assert!(app.revoke_plugin_key(guild_id, &next).await.unwrap());
    assert_eq!(status(&new).await, 401);
    app.errors.flush().await;
    let told = r#""BotError" WHERE operation LIKE 'Use the plugin key%'"#;
    assert!(site.count(told).await > 0);

    let mut made = 0;
    while let Issued::Key { .. } = site.issue(&[], None).await {
        made += 1;
        assert!(made < 20, "there's no limit");
    }

    assert!(made > 0);

    // An app the server disconnected has no use for its keys.
    site.run(r#"DELETE FROM "PluginKey""#).await;
    let (_, key) = site.key(&[], None).await;
    site.set(json!([])).await;
    let (code, body) = site.plug(&key, me, json!({})).await;
    assert_eq!(
        (code, &body["error"]["code"]),
        (403, &json!("not_connected"))
    );
}

#[tokio::test]
async fn plugins_are_limited_each_minute() {
    let site = Site::start("plugin_rates", false).await;
    site.set(app_with(json!([]))).await;
    let (_, slow) = site.key(&[], Some(2)).await;
    let (_, fast) = site.key(&[], Some(1_000)).await;

    // Everything here has to fall into one minute.
    let second = Timestamp::now().as_second().rem_euclid(60);
    if second > 45 {
        sleep(Duration::from_secs(60 - second as u64)).await;
    }

    let call = async |key: &str| site.plug(key, ("GET", "/v1/me"), json!({})).await.0;
    let mut answers = Vec::new();
    for _ in 0..4 {
        answers.push(call(&slow).await);
    }

    assert_eq!(answers, [200, 200, 429, 429]);

    // Calls past a key's limit took nothing from the 60 that the whole server has.
    for _ in 0..58 {
        assert_eq!(call(&fast).await, 200);
    }

    assert_eq!(call(&fast).await, 429);
    site.app().errors.flush().await;
    let told = r#""BotError" WHERE operation LIKE 'Take calls from the plugin app%'"#;
    assert!(site.count(told).await > 0);
}

#[tokio::test]
async fn plugins_send_signals_and_follow_cases() {
    let site = Site::start("plugin_signals", false).await;
    let on = json!([{ "kind": CHEATING, "label": "Cheating", "weight": 100 }]);
    site.set(app_with(on)).await;
    let (_, key) = site.key(&[], None).await;
    let signals = ("POST", "/v1/signals");
    let signal = |kind: &str, key: &str| {
        json!({
            "kind": kind, "version": 2, "member": TARGET, "key": key,
            "evidence": { "score": 5, "note": "a private note" },
        })
    };

    let batch = |signal: Value| json!({ "signals": [signal] });
    let result = async |key: &str, sent: Value| {
        let (code, body) = site.plug(key, signals, batch(sent)).await;
        assert_eq!(code, 200, "{body}");
        body["signals"][0]["status"].as_str().unwrap().to_owned()
    };

    // Kinds have to be declared first, and newer versions can't be taken back.
    assert_eq!(result(&key, signal(CHEATING, "one")).await, "rejected");
    let declare = |version: i32, kind: &str| {
        json!({ "kinds": [{
            "kind": kind, "version": version, "label": "Cheating", "display": "{score}: {note}",
            "fields": [
                { "name": "score", "type": "number" },
                { "name": "note", "type": "text", "optional": true },
            ],
        }] })
    };

    let manifest = ("PUT", "/v1/manifest");
    for (sent, expected) in [
        (declare(2, CHEATING), 200),
        (declare(1, CHEATING), 409),
        (declare(2, "other.cheating"), 400),
    ] {
        let (code, body) = site.plug(&key, manifest, sent).await;
        assert_eq!(code, expected, "{body}");
    }

    assert_eq!(result(&key, signal(CHEATING, "one")).await, "stored");
    assert_eq!(result(&key, signal(CHEATING, "one")).await, "duplicate");
    let off = signal("own.watcher.other", "two");
    assert_eq!(result(&key, off).await, "rejected");
    let (_, other) = site.key(&["own.watcher.other"], None).await;
    assert_eq!(result(&other, signal(CHEATING, "two")).await, "rejected");
    site.finish().await;

    // An app follows the cases its signals are in, and learns nothing else about them.
    let (_, body) = site.plug(&key, ("GET", "/v1/cases"), json!({})).await;
    let case = &body["cases"][0];
    assert_eq!(
        (&case["member"], &case["keys"]),
        (&json!(TARGET), &json!(["one"]))
    );
    assert!(!body.to_string().contains("private note"));
    let path = format!("/v1/cases?after={}", body["next"].as_str().unwrap());
    let (_, body) = site.plug(&key, ("GET", &path), json!({})).await;
    assert_eq!(body["cases"], json!([]));

    let (code, _) = site.plug(&key, ("GET", "/v1/cases/1"), json!({})).await;
    assert_eq!(code, 200);
    let hidden = site.open("310000000000000001", CHANNEL, json!({})).await;
    site.run(r#"DELETE FROM "DetectionCaseSignal" WHERE signal_id = 1"#)
        .await;

    for id in [hidden, 99] {
        let path = format!("/v1/cases/{id}");
        assert_eq!(site.plug(&key, ("GET", &path), json!({})).await.0, 404);
    }

    let (code, _) = site.plug(&key, ("POST", "/v1/heartbeat"), json!({})).await;
    assert_eq!(code, 200);
    assert_eq!(site.count(r#""PluginAppState""#).await, 1);

    // What can't be read is refused.
    assert_eq!(site.plug(&key, signals, json!({})).await.0, 400);
    assert_eq!(
        site.plug(&key, ("GET", "/v1/signals"), json!({})).await.0,
        405
    );
    assert_eq!(site.plug(&key, ("GET", "/v2"), json!({})).await.0, 404);
    let large = json!({ "text": "x".repeat(70_000) });
    assert_eq!(site.plug(&key, signals, large).await.0, 413);

    let bearer = format!("Bearer {key}");
    let headers = [("authorization", &*bearer), ("content-type", "text/plain")];
    let sent = batch(signal(CHEATING, "three")).to_string();
    assert_eq!(site.send(signals, &headers, sent).await.0, 400);
    let health = site.send(("GET", "/health"), &[], String::new()).await;
    assert_eq!(health, (200, json!({ "ok": true })));
}
