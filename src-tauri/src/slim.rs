//! Fork (slim): what this fork's launcher leaves out, so it starts and runs lighter. The window
//! (ui/app.js, `SLIM`) hides the same things; these are the core's half.
//!
//! - Big Picture mode: never started, not by the setting, `--bigpicture` or the tray. A
//!   `start_in_tv` saved by an older version is kept in settings.json but not acted on.
//! - The RecompStore account: never signed in. A sign-in saved by an older version stays in
//!   account.json (signing in again later needs nothing more than turning this off) but is never
//!   read, so cloud saves, play time and library sync stay off and nothing is sent with a token.

pub const NO_BIG_PICTURE: bool = true;
pub const NO_ACCOUNT: bool = true;
