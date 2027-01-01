//! A stand-in for the relay that keeps messages in memory.

use std::{
    collections::HashMap,
    sync::{Arc, Mutex, Once},
};

use repaint_service::{
    Address,
    protocol::{
        OP_PING, RESPONSE_OFFSET, encode_frame,
        messages::{
            OP_GET, OP_MARK_DELETED, OP_RECENT_BY_AUTHOR, OP_SEARCH_BY_AUTHOR, OP_SEARCH_CHANNEL,
            OP_UPDATE_CONTENT, OP_USAGE, StoredMessage, VERSION,
        },
        read_frame,
    },
};
use serde_json::{Value, json};
use tokio::{
    io::{AsyncBufReadExt, AsyncReadExt, AsyncWriteExt, BufReader},
    net::{TcpListener, TcpStream},
};

use crate::lib::{cache::Cache, discord::Discord};

/// Lets tests connect to services, and to the dashboard's API. Their token is 32 bytes of 7.
pub fn set_token() {
    static ONCE: Once = Once::new();
    // SAFETY: only tests that called this read it, and each waits for this to finish first.
    ONCE.call_once(|| unsafe {
        std::env::set_var("SERVICE_TOKEN", "7".repeat(32));
        std::env::set_var("DASHBOARD_API_TOKEN", "7".repeat(32));
    });
}

#[derive(Clone, Default)]
pub struct FakeRelay {
    messages: Arc<Mutex<Vec<StoredMessage>>>,
    /// What's answered to requests about storage, by their opcode.
    pub storage: Arc<Mutex<HashMap<u8, Vec<Value>>>>,
    /// The requests about storage.
    pub asked: Arc<Mutex<Vec<(u8, Value)>>>,
}

impl FakeRelay {
    pub async fn start() -> (Self, Address) {
        set_token();
        let listener = TcpListener::bind("127.0.0.1:0").await.unwrap();
        let address = listener.local_addr().unwrap().to_string();
        let relay = Self::default();
        let own = relay.clone();
        tokio::spawn(async move {
            while let Ok((mut stream, _)) = listener.accept().await {
                let mut token = [0; 36];
                stream.read_exact(&mut token).await.unwrap();
                tokio::spawn(own.clone().serve(stream));
            }
        });

        (relay, Address::Tcp(address))
    }

    pub fn store(&self, message: StoredMessage) {
        self.messages.lock().unwrap().push(message);
    }

    pub fn get(&self, id: &str) -> Option<StoredMessage> {
        let messages = self.messages.lock().unwrap();
        messages.iter().find(|message| message.id == id).cloned()
    }

    async fn serve(self, mut stream: TcpStream) {
        while let Ok(Some(frame)) = read_frame(&mut stream).await {
            let opcode = frame.opcode + RESPONSE_OFFSET;
            let reply = if frame.opcode == OP_PING {
                encode_frame(opcode, frame.request_id, &(VERSION,))
            } else {
                let request: Value = rmp_serde::from_slice(&frame.payload).unwrap();
                let prepared = {
                    let mut storage = self.storage.lock().unwrap();
                    let answers = storage.get_mut(&frame.opcode);
                    answers
                        .filter(|answers| !answers.is_empty())
                        .map(|answers| answers.remove(0))
                };
                if let Some(prepared) = prepared {
                    self.asked.lock().unwrap().push((frame.opcode, request));
                    let reply = encode_frame(opcode, frame.request_id, &prepared);
                    stream.write_all(&reply.unwrap()).await.unwrap();
                    continue;
                }

                match self.answer(frame.opcode, &request) {
                    Some(found) => encode_frame(opcode, frame.request_id, &found),
                    None if frame.opcode == OP_USAGE => {
                        encode_frame(opcode, frame.request_id, &json!({}))
                    }
                    None => encode_frame(opcode, frame.request_id, &()),
                }
            };

            stream.write_all(&reply.unwrap()).await.unwrap();
        }
    }

    /// Finds messages, or changes them and finds none.
    fn answer(&self, opcode: u8, request: &Value) -> Option<Vec<StoredMessage>> {
        let mut messages = self.messages.lock().unwrap();
        let guild_id = &request[0];
        let names = |list: &Value, id: &String| {
            let list = list.as_array().unwrap();
            list.is_empty() || list.contains(&json!(id))
        };
        let number = |id: &Value| id.as_str().map(|id| id.parse::<u64>().unwrap());
        let is_between = |message: &StoredMessage, from: Option<u64>, before: Option<u64>| {
            let id: u64 = message.id.parse().unwrap();
            from.is_none_or(|from| id >= from) && before.is_none_or(|before| id < before)
        };
        let is_wanted = |message: &StoredMessage| match opcode {
            OP_GET | OP_MARK_DELETED => names(&request[1], &message.id),
            OP_UPDATE_CONTENT => request[1] == json!(message.id),
            OP_RECENT_BY_AUTHOR => {
                !message.deleted
                    && request[1] == json!(message.channel_id)
                    && request[2] == json!(message.author_id)
            }
            OP_SEARCH_BY_AUTHOR => {
                let after = number(&request[4]).map(|id| id + 1);
                names(&request[1], &message.author_id)
                    && names(&request[2], &message.channel_id)
                    && is_between(message, after, number(&request[3]))
            }
            OP_SEARCH_CHANNEL => {
                request[1] == json!(message.channel_id)
                    && (request[2].is_null() || request[2] == json!(message.author_id))
                    && is_between(message, number(&request[3]), number(&request[4]))
            }
            _ => false,
        };

        let found = messages
            .iter_mut()
            .filter(|message| *guild_id == json!(message.guild_id))
            .filter(|message| is_wanted(message));
        match opcode {
            OP_MARK_DELETED => found.for_each(|message| message.deleted = true),
            OP_UPDATE_CONTENT => {
                found.for_each(|message| message.content = request[2].as_str().map(str::to_owned));
            }
            OP_USAGE => {}
            _ => {
                let mut found: Vec<_> = found.map(|message| message.clone()).collect();
                found.sort_by_key(|message| std::cmp::Reverse(message.id.parse::<u64>().unwrap()));
                if let Some(limit) = request.as_array().and_then(|all| all.last()?.as_u64()) {
                    found.truncate(limit as usize);
                }
                return Some(found);
            }
        }

        None
    }
}

// A stand-in for Discord that writes down what it's asked.

/// What Repaint asked Discord.
#[derive(Clone, Debug)]
pub struct Asked {
    /// Such as `GET users/1`.
    pub what: String,
    pub headers: HashMap<String, String>,
    /// Null when it wasn't JSON.
    pub body: Value,
    pub raw: String,
}

/// A status, headers and a body.
pub type Answer = (u16, Vec<(&'static str, String)>, Value);

#[derive(Default)]
struct State {
    asked: Vec<Asked>,
    /// What to answer, by what's asked. The last one stays.
    answers: HashMap<String, Vec<Answer>>,
    /// How many messages were made up.
    sent: u64,
}

pub struct FakeDiscord {
    pub address: String,
    state: Arc<Mutex<State>>,
}

impl FakeDiscord {
    pub async fn start() -> Self {
        let listener = TcpListener::bind("127.0.0.1:0").await.unwrap();
        let address = format!("http://{}", listener.local_addr().unwrap());
        let state = Arc::new(Mutex::new(State::default()));
        tokio::spawn({
            let state = Arc::clone(&state);
            async move {
                while let Ok((stream, _)) = listener.accept().await {
                    tokio::spawn(serve(stream, Arc::clone(&state)));
                }
            }
        });

        Self { address, state }
    }

    pub fn client(&self, cache: &Arc<Cache>) -> Discord {
        Discord::at(&self.address, "secret", Arc::clone(cache)).unwrap()
    }

    /// Says what to answer. Several for the same question are given in order. What nothing was
    /// said about gets 404 when it's a GET, and otherwise a message.
    pub fn answer(&self, what: &str, status: u16, body: Value) {
        self.answer_with(what, (status, Vec::new(), body));
    }

    /// Says what to answer from now on, in place of what was said before.
    pub fn answer_instead(&self, what: &str, status: u16, body: Value) {
        self.state.lock().unwrap().answers.remove(what);
        self.answer(what, status, body);
    }

    pub fn answer_with(&self, what: &str, answer: Answer) {
        let mut state = self.state.lock().unwrap();
        state
            .answers
            .entry(what.to_owned())
            .or_default()
            .push(answer);
    }

    /// Takes what was asked since the last time.
    pub fn asked(&self) -> Vec<Asked> {
        std::mem::take(&mut self.state.lock().unwrap().asked)
    }
}

async fn serve(stream: TcpStream, state: Arc<Mutex<State>>) {
    let mut stream = BufReader::new(stream);
    loop {
        let mut line = String::new();
        if stream.read_line(&mut line).await.unwrap_or_default() == 0 {
            return;
        }

        let mut parts = line.split(' ');
        let method = parts.next().unwrap();
        let path = parts.next().unwrap();
        let what = format!(
            "{method} {}",
            path.trim_start_matches("/api/v10").trim_start_matches('/')
        );

        let mut headers = HashMap::new();
        loop {
            let mut line = String::new();
            stream.read_line(&mut line).await.unwrap();
            let Some((name, value)) = line.trim_end().split_once(": ") else {
                break;
            };
            headers.insert(name.to_lowercase(), value.to_owned());
        }

        let length = headers.get("content-length");
        let mut body = vec![0; length.map_or(0, |length| length.parse().unwrap())];
        stream.read_exact(&mut body).await.unwrap();

        let (status, extra, answer) = {
            let mut state = state.lock().unwrap();
            state.asked.push(Asked {
                what: what.clone(),
                headers,
                body: serde_json::from_slice(&body).unwrap_or_default(),
                raw: String::from_utf8_lossy(&body).into_owned(),
            });
            match state.answers.get_mut(&what) {
                Some(answers) if answers.len() > 1 => answers.remove(0),
                Some(answers) => answers[0].clone(),
                None if method == "GET" => (404, Vec::new(), json!({ "code": 0 })),
                None => {
                    let id = (7 + state.sent).to_string();
                    state.sent += u64::from(method == "POST");
                    let sent = json!({ "id": id, "channel_id": super::CHANNEL });
                    (200, Vec::new(), sent)
                }
            }
        };

        let mut head = format!("HTTP/1.1 {status} Answer\r\n");
        for (name, value) in extra {
            head += &format!("{name}: {value}\r\n");
        }

        let answer = answer.to_string();
        head += &format!("content-length: {}\r\n\r\n{answer}", answer.len());
        stream.write_all(head.as_bytes()).await.unwrap();
    }
}
