//! What the services' tests share.

use std::{process::Command, sync::OnceLock};

/// Starts a container that stops and removes itself after ten minutes. It replaces the one from the
/// last run, so they don't pile up, and two runs at once would break each other.
///
/// # Arguments
///
/// * `name` - What it's called in Docker, after `repaint-test-`.
/// * `settings` - Its environment variables, such as `NAME=value`.
fn start_container(
    name: &str,
    image: &str,
    port: u16,
    settings: &[&str],
    command: &[&str],
) -> String {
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

    let name = format!("repaint-test-{name}");

    // There may be none to remove.
    let _ = Command::new("docker").args(["rm", "-f", &name]).output();
    let publish = format!("127.0.0.1::{port}");
    let mut arguments = vec!["run", "-d", "--rm", "--name", &name, "-p", &publish];
    arguments.extend(settings.iter().flat_map(|setting| ["-e", *setting]));
    arguments.extend([image, "timeout", "600"]);
    arguments.extend(command);

    let id = run(&arguments);
    let address = run(&["port", &id, &port.to_string()]);

    address.lines().next().expect("the port is open").to_owned()
}

/// Gets the address of a Redis server that every test of a program shares. It needs Docker.
pub fn redis_server() -> &'static str {
    static ADDRESS: OnceLock<String> = OnceLock::new();
    ADDRESS.get_or_init(|| start_container("redis", "redis:8-alpine", 6379, &[], &["redis-server"]))
}

/// Gets the address of a PostgreSQL server that every test of a program shares, without a
/// database's name. It needs Docker, and may still be starting.
pub fn postgres_server() -> &'static str {
    static ADDRESS: OnceLock<String> = OnceLock::new();
    ADDRESS.get_or_init(|| {
        let address = start_container(
            "postgres",
            "postgres:17-alpine",
            5432,
            &["POSTGRES_HOST_AUTH_METHOD=trust"],
            // Tests don't need their data to survive a crash.
            &["docker-entrypoint.sh", "postgres", "-c", "fsync=off"],
        );

        format!("postgresql://postgres@{address}")
    })
}
