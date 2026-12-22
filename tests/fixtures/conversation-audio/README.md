# German conversation input

These are synthetic local Piper samples (`de_DE-thorsten-high`, 2026-12-22). They contain no microphone recordings or personal content.

The inputs were “Fünf.”, “Nein.”, “Stopp.”, “Ja.” and the unprompted control “Warum?”. Each isolated sample was fed to the conversation capture path at 48 kHz, in blocks of 2,048 samples, followed by silence. The saved files are the resulting mono PCM16 WAV payloads at 16 kHz. They pin the actual input to the bundled Whisper decoder. They do not measure room acoustics, real speakers or echo cancellation.

With the bundled model prepared, run from the application directory:

```sh
cargo test --locked --manifest-path src-tauri/Cargo.toml --lib conversation_short_replies_offline -- --ignored --nocapture
```
