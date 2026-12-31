//! What the services' tests share.

use std::{process::Command, sync::OnceLock};

/// Starts a container that stops and removes itself after ten minutes.
fn start_container(image: &str, port: u16, command: &str) -> String {
    let run = |arguments: &[&str]| {
        let output = Command::new("docker")
            .args(arguments)
            .output()
            .expect("Docker is installed");
        assert!(
            output.status.success(),
            "{}",
            String::from_utf8_lossy(&output.stderr)
        );
        String::from_utf8_lossy(&output.stdout).trim().to_owned()
    };
    let publish = format!("127.0.0.1::{port}");
    let id = run(&[
        "run", "-d", "--rm", "-p", &publish, image, "timeout", "600", command,
    ]);
    let address = run(&["port", &id, &port.to_string()]);
    address.lines().next().expect("the port is open").to_owned()
}

/// Gets the address of a Redis server that every test of a program shares. It needs Docker.
pub fn redis_server() -> &'static str {
    static ADDRESS: OnceLock<String> = OnceLock::new();
    ADDRESS.get_or_init(|| start_container("redis:8-alpine", 6379, "redis-server"))
}
