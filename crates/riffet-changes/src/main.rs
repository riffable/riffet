#[allow(dead_code)]
#[path = "../../riffet-index/src/protocol.rs"]
mod protocol;
mod server;
mod watch;

use serde_json::{json, Value};
use std::{env, io, path::PathBuf, time::Duration};

const BUILD_HASH: &str = match option_env!("RIFFET_CHANGES_HASH") {
    Some(h) => h,
    None => "development",
};
fn version() -> Value {
    json!({"ok":true,"service":"riffet-changes","commandSnapshots":1,"version":env!("CARGO_PKG_VERSION"),"protocolVersion":protocol::PROTOCOL_VERSION,"buildHash":BUILD_HASH,"formatVersion":riffet_changes::FORMAT_VERSION})
}
fn main() -> io::Result<()> {
    let args: Vec<_> = env::args().collect();
    match args.get(1).map(String::as_str) {
        Some(op @ ("command-snapshot" | "command-diff" | "checkpoint-files")) => {
            riffet_changes::command::run(op)
        }
        Some("version") => {
            println!("{}", version());
            Ok(())
        }
        Some("serve") => {
            let opt = |key: &str| args.windows(2).find(|p| p[0] == key).map(|p| p[1].as_str());
            let path = |name| {
                opt(name)
                    .map(PathBuf::from)
                    .filter(|p| p.is_absolute())
                    .ok_or_else(|| {
                        io::Error::new(
                            io::ErrorKind::InvalidInput,
                            "expected absolute socket and state paths",
                        )
                    })
            };
            let state = path("--state-dir")?;
            let socket = path("--socket")?;
            let limits = opt("--budgets").unwrap_or("{}");
            let budget: Value = serde_json::from_str(limits)?;
            env::set_var("RIFFET_CHANGES_BUDGET", limits);
            let idle = Duration::from_millis(
                opt("--idle-exit-ms")
                    .and_then(|v| v.parse().ok())
                    .unwrap_or(900000),
            );
            server::serve(
                &state,
                &socket,
                opt("--index-socket").map(PathBuf::from),
                idle,
                budget,
            )
        }
        _ => Err(io::Error::new(
            io::ErrorKind::InvalidInput,
            "expected version or serve --socket PATH --state-dir PATH",
        )),
    }
}
