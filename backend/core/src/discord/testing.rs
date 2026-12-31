//! A stand-in for Discord that writes down what it's asked.

use std::{
    collections::HashMap,
    sync::{Arc, Mutex},
};

use serde_json::{Value, json};
use tokio::{
    io::{AsyncBufReadExt, AsyncReadExt, AsyncWriteExt, BufReader},
    net::{TcpListener, TcpStream},
};

use super::Discord;
use crate::cache::Cache;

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
    address: String,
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
        let (method, path) = (parts.next().unwrap(), parts.next().unwrap());
        let what = format!("{method} {}", path.trim_start_matches("/api/v10/"));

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
                    let sent = json!({ "id": id, "channel_id": crate::testing::CHANNEL });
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
