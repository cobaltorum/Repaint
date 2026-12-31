//! Settings read from the environment.

use std::{env, io, path::Path};

/// Reads a setting, or none when it's unset or empty.
pub fn text(name: &str) -> Option<String> {
    env::var(name).ok().filter(|value| !value.is_empty())
}

/// Reads a whole-number setting within bounds, or its default when it's unset or empty.
///
/// # Errors
///
/// Returns what to fix when it's anything else.
pub fn number(name: &str, default: u64, minimum: u64, maximum: u64) -> Result<u64, String> {
    let Some(value) = text(name).filter(|value| !value.trim().is_empty()) else {
        return Ok(default);
    };

    value
        .trim()
        .parse::<u64>()
        .ok()
        .filter(|value| (minimum..=maximum).contains(value))
        .ok_or_else(|| format!("{name} must be a whole number from {minimum} to {maximum}."))
}

/// Reads GATEWAY_NAMESPACE, which starts every Redis key.
///
/// # Errors
///
/// Returns what to fix when it holds characters that don't belong in a key.
pub fn namespace() -> Result<String, String> {
    let namespace = text("GATEWAY_NAMESPACE").unwrap_or_else(|| "repaint".to_owned());
    let is_valid = namespace.len() <= 128
        && namespace
            .bytes()
            .all(|byte| byte.is_ascii_alphanumeric() || b":_-".contains(&byte));

    if is_valid {
        Ok(namespace)
    } else {
        Err("GATEWAY_NAMESPACE may only hold letters, digits, ':', '_', and '-'.".to_owned())
    }
}

/// Loads the `.env` file in a service's folder. Variables already set in the environment win, so
/// Compose and the shell can still override it. A missing file is fine.
///
/// Call it before starting any threads: setting variables isn't safe while others may read them.
///
/// # Errors
///
/// Returns an error when the file exists but can't be read.
pub fn load_file(folder: &str) -> io::Result<()> {
    let path = Path::new(folder).join(".env");

    match dotenvy::from_path(&path) {
        Ok(()) => Ok(()),
        Err(error) if error.not_found() => Ok(()),
        Err(error) => Err(io::Error::other(format!(
            "Could not read {}: {error}",
            path.display()
        ))),
    }
}
