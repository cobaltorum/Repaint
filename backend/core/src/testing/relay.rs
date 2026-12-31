//! A stand-in for the relay that keeps messages in memory.

use std::sync::{Arc, Mutex, Once};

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
    io::{AsyncReadExt, AsyncWriteExt},
    net::{TcpListener, TcpStream},
};

/// Lets tests connect to services. Their token is 32 bytes of 7.
pub fn set_token() {
    static ONCE: Once = Once::new();
    // SAFETY: only tests that called this read it, and each waits for this to finish first.
    ONCE.call_once(|| unsafe { std::env::set_var("SERVICE_TOKEN", "7".repeat(32)) });
}

#[derive(Clone, Default)]
pub struct FakeRelay {
    messages: Arc<Mutex<Vec<StoredMessage>>>,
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
        let found = messages.iter_mut();
        let found = found.filter(|message| *guild_id == json!(message.guild_id));
        let found = found.filter(|message| is_wanted(message));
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
