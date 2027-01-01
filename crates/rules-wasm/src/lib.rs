//! The settings' rules and the message templates, for the frontends to run as WebAssembly.
//!
//! Everything goes through [`answer`], which takes a function's name and arguments as a JSON list
//! and gives back JSON. That keeps the JavaScript side to a few lines. See `packages/rules`.

#[cfg(feature = "server")]
mod server;

use repaint_config::{
    Settings,
    detection::{Detection, Flow, RiskCheck, compile_scan_condition},
    expressions::{Expression, Type},
};
use repaint_responses::VariableGroup;
use serde::de::DeserializeOwned;
use serde_json::{Value, json};

/// An answer, or why the call itself was wrong.
type Answer = Result<Value, String>;

/// Runs a function: `["checkFlow", {…}]` gives `{"value": …}`, or `{"error": "…"}`.
pub fn answer(request: &str) -> String {
    let answer = serde_json::from_str(request)
        .map_err(|error| error.to_string())
        .and_then(|(name, arguments): (String, Value)| run(&name, arguments));
    let answer = match answer {
        Ok(value) => json!({ "value": value }),
        Err(error) => json!({ "error": error }),
    };
    answer.to_string()
}

fn run(name: &str, arguments: Value) -> Answer {
    match name {
        "checkFlow" => {
            let [flow] = take(arguments)?;
            checked::<Flow>(flow)
        }
        "checkScanCondition" => {
            let [condition]: [String; 1] = take(arguments)?;
            let problem = (!condition.trim().is_empty())
                .then(|| compile_scan_condition(&condition).err())
                .flatten();
            Ok(json!(problem.map(|problem| problem.message)))
        }
        "checkExpression" => {
            let (source, variables): (String, VariableGroup) = take(arguments)?;
            let resolve = |name: &str| variables.get(name).map(|found| Type::of_variable(found));
            Ok(match Expression::compile(&source, resolve) {
                Ok(expression) => json!({ "type": expression.kind }),
                Err(problem) => json!({ "problem": problem.message }),
            })
        }
        "hasContentFlow" => {
            let (detection, flow_limit): (Detection, usize) = take(arguments)?;
            Ok(json!(detection.has_content_flow(flow_limit)))
        }
        "setContentScanning" => {
            let (mut detection, enabled, flow_limit): (Detection, bool, usize) = take(arguments)?;
            let has_room = detection.set_content_scanning(enabled, flow_limit);
            Ok(json!(has_room.then_some(detection)))
        }
        "setImageBackup" => {
            let (mut detection, enabled, flow_limit): (Detection, bool, usize) = take(arguments)?;
            detection.set_image_backup(enabled, flow_limit);
            Ok(json!(detection))
        }
        "receivesImageBackup" => {
            let [flow]: [Flow; 1] = take(arguments)?;
            Ok(json!(flow.receives_image_backup()))
        }
        "sendImageBackupTo" => {
            let (mut detection, flow_id): (Detection, String) = take(arguments)?;
            detection.send_image_backup_to(&flow_id);
            Ok(json!(detection))
        }
        "setRiskCheck" => {
            let (mut detection, check, enabled, flow_limit): (Detection, String, bool, usize) =
                take(arguments)?;
            let check = RiskCheck::ALL.iter().find(|found| found.name() == check);
            let check = *check.ok_or("There's no such check.")?;
            let has_room = detection.set_risk_check(check, enabled, flow_limit);
            Ok(json!(has_room.then_some(detection)))
        }
        #[cfg(feature = "server")]
        _ => server::run(name, arguments),
        #[cfg(not(feature = "server"))]
        _ => Err(format!("There's no function called {name}.")),
    }
}

fn take<T: DeserializeOwned>(arguments: Value) -> Result<T, String> {
    serde_json::from_value(arguments).map_err(|error| error.to_string())
}

/// Checked settings with what was missing filled in, or what's wrong with them.
fn checked<T: Settings>(settings: Value) -> Answer {
    Ok(match T::read(settings) {
        Ok(settings) => json!({ "value": settings }),
        Err(issues) => json!({ "issues": issues }),
    })
}

/// How JavaScript hands text over and gets it back. Each side says how long its text is.
#[cfg(target_arch = "wasm32")]
mod memory {
    /// Makes room for a request.
    #[unsafe(no_mangle)]
    extern "C" fn reserve(length: usize) -> *mut u8 {
        Box::into_raw(vec![0_u8; length].into_boxed_slice()).cast()
    }

    /// Takes the request, and gives back where the answer is, with its length in the upper half.
    ///
    /// # Safety
    ///
    /// The address and length have to be from [`reserve`], and used once.
    #[unsafe(no_mangle)]
    unsafe extern "C" fn call(request: *mut u8, length: usize) -> u64 {
        // SAFETY: the caller promises that `reserve` made this.
        let request = unsafe { Box::from_raw(std::ptr::slice_from_raw_parts_mut(request, length)) };
        let answer = super::answer(&String::from_utf8_lossy(&request)).into_boxed_str();
        let length = answer.len() as u64;
        (length << 32) | Box::into_raw(answer).cast::<u8>() as u64
    }

    /// Frees an answer that was read.
    ///
    /// # Safety
    ///
    /// The address and length have to be from [`call`], and used once.
    #[unsafe(no_mangle)]
    unsafe extern "C" fn release(answer: *mut u8, length: usize) {
        // SAFETY: the caller promises that `call` made this.
        drop(unsafe { Box::from_raw(std::ptr::slice_from_raw_parts_mut(answer, length)) });
    }
}
