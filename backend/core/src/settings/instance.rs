//! What whoever runs this copy of Repaint sets, in `repaint.config.yml`.

use std::{fs, io};

use repaint_config::{Settings, instance::Instance};
use repaint_service::environment;
use serde_json::Value;

use super::place;

const FILE: &str = "repaint.config.yml";

/// Reads the file from the folder Repaint runs in, or its contents from REPAINT_CONFIG for hosts
/// that can't mount a file.
///
/// # Errors
///
/// Returns what to fix when it's missing or wrong.
pub fn load() -> Result<Instance, String> {
    let text = match environment::text("REPAINT_CONFIG") {
        Some(text) => text,
        None => fs::read_to_string(FILE).map_err(|error| match error.kind() {
            io::ErrorKind::NotFound => {
                format!("{FILE} is missing. Copy repaint.config.example.yml to it.")
            }
            _ => format!("{FILE} can't be read: {error}."),
        })?,
    };
    read(&text)
}

fn read(text: &str) -> Result<Instance, String> {
    let settings: Value = serde_saphyr::from_str(text)
        .map_err(|error| format!("{FILE} can't be read: {}.", error.without_snippet()))?;

    Instance::read(settings).map_err(|issues| {
        let problems: Vec<_> = issues
            .iter()
            .map(|issue| format!("{}: {}", place(&issue.path), issue.message))
            .collect();
        format!("{FILE} has mistakes. {}", problems.join(" "))
    })
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn reads_the_example() {
        let example = include_str!("../../../../repaint.config.example.yml");
        let instance = read(example).unwrap();
        assert_eq!(instance.database.messages.ttl, 604_800_000.0);
        assert_eq!(instance.database.reports.expiration_job_interval, 300_000.0);
        assert!(instance.detection.jev.images);
    }

    #[test]
    fn says_what_is_wrong() {
        let error = read("database:\n  messages:\n    ttl: soon\n").unwrap_err();
        assert!(error.contains("database.messages.ttl"), "{error}");
        assert!(read("a: [").unwrap_err().contains("can't be read"));
    }
}
