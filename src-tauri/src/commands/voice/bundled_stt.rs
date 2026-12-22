//! Offline STT shipped with the installer. No executable lookup, account or Python install.
use super::{
    filter_recognizer_output, normalize_base64, structured_error, LocalSttPayload, LocalSttResponse,
};
use base64::Engine;
use serde::Deserialize;
use sha2::{Digest, Sha256};
use std::io::{Cursor, Read};
use std::path::{Path, PathBuf};
use std::sync::{Mutex, OnceLock};
use std::time::{Duration, Instant, SystemTime};
use tauri::{AppHandle, Manager};
use whisper_rs::{
    FullParams, SamplingStrategy, WhisperContext, WhisperContextParameters, WhisperState,
    WhisperTokenId,
};

struct AbortCheck {
    cancellation: crate::commands::owned_processes::CancellationToken,
    started: Instant,
}

unsafe extern "C" fn should_abort(data: *mut std::ffi::c_void) -> bool {
    // `transcribe` owns this stack value until synchronous full() has joined its workers.
    let check = unsafe { &*(data.cast::<AbortCheck>()) };
    check.cancellation.check().is_err() || check.started.elapsed() > Duration::from_secs(30)
}

#[derive(Deserialize)]
struct Model {
    file: String,
    bytes: u64,
    sha256: String,
}

fn model() -> Model {
    serde_json::from_str(include_str!("../../../voice-model.json"))
        .expect("pinned voice model metadata")
}

pub(super) fn model_path(app: &AppHandle) -> Result<PathBuf, String> {
    let root = app
        .path()
        .resource_dir()
        .map_err(|e| structured_error("voice_resources", &e.to_string()))?;
    let installed = root.join("voice");
    #[cfg(debug_assertions)]
    if !installed.join(model().file).is_file() {
        return verified_model(
            &Path::new(env!("CARGO_MANIFEST_DIR")).join("../../.lmzdev/artifacts/runtime/voice"),
        );
    }
    verified_model(&installed)
}

pub(super) fn verified_model(root: &Path) -> Result<PathBuf, String> {
    type Verified = (PathBuf, u64, Option<SystemTime>);
    static VERIFIED: OnceLock<Mutex<Option<Verified>>> = OnceLock::new();
    let expected = model();
    let path = root.join(&expected.file);
    let meta = std::fs::metadata(&path).map_err(|_| structured_error(
        "bundled_stt_missing", "Das mitgelieferte Whisper-Modell fehlt. Bitte die aktuelle vollständige Luczor-App installieren."))?;
    if !meta.is_file() || meta.len() != expected.bytes {
        return Err(structured_error(
            "bundled_stt_invalid",
            "Das mitgelieferte Whisper-Modell ist unvollständig.",
        ));
    }
    let identity = (path.clone(), meta.len(), meta.modified().ok());
    let mut verified = VERIFIED
        .get_or_init(|| Mutex::new(None))
        .lock()
        .map_err(|_| structured_error("stt_lock", "Modellprüfung ist nicht verfügbar."))?;
    if verified.as_ref() != Some(&identity) {
        let mut file = std::fs::File::open(&path)
            .map_err(|e| structured_error("stt_model", &e.to_string()))?;
        let mut hash = Sha256::new();
        let mut buffer = [0u8; 65536];
        loop {
            let n = file
                .read(&mut buffer)
                .map_err(|e| structured_error("stt_model", &e.to_string()))?;
            if n == 0 {
                break;
            }
            hash.update(&buffer[..n]);
        }
        if format!("{:x}", hash.finalize()) != expected.sha256 {
            return Err(structured_error(
                "bundled_stt_invalid",
                "Die Prüfsumme des Whisper-Modells stimmt nicht.",
            ));
        }
        *verified = Some(identity);
    }
    Ok(path)
}

fn decode_audio(payload: &LocalSttPayload) -> Result<Vec<f32>, String> {
    if payload.base64.len() > 1_500_000 {
        return Err(structured_error(
            "stt_audio_limit",
            "Der Sprachabschnitt ist zu lang.",
        ));
    }
    let bytes = base64::engine::general_purpose::STANDARD
        .decode(normalize_base64(&payload.base64))
        .map_err(|e| structured_error("audio_decode", &e.to_string()))?;
    let mut reader = hound::WavReader::new(Cursor::new(bytes))
        .map_err(|e| structured_error("wav_open", &e.to_string()))?;
    let spec = reader.spec();
    if spec.channels != 1
        || spec.sample_rate != 16_000
        || spec.bits_per_sample != 16
        || spec.sample_format != hound::SampleFormat::Int
        || reader.duration() > 16_000 * 30
    {
        return Err(structured_error(
            "stt_audio_format",
            "Spracheingabe benötigt Mono-PCM mit 16 kHz und 16 Bit, maximal 30 Sekunden.",
        ));
    }
    reader
        .samples::<i16>()
        .map(|sample| {
            sample
                .map(|v| v as f32 / 32768.0)
                .map_err(|e| structured_error("wav_samples", &e.to_string()))
        })
        .collect()
}

fn language_code(value: Option<&str>) -> Result<Option<String>, String> {
    let code = value
        .unwrap_or("auto")
        .trim()
        .split(['-', '_'])
        .next()
        .unwrap_or("auto")
        .to_ascii_lowercase();
    if code.is_empty() || code == "auto" {
        return Ok(None);
    }
    if whisper_rs::get_lang_id(&code).is_none() {
        return Err(structured_error(
            "stt_language",
            "Die gewählte Sprache wird von Whisper nicht unterstützt.",
        ));
    }
    Ok(Some(code))
}

struct Decoder {
    path: PathBuf,
    state: WhisperState,
    short_reply_tokens: Vec<WhisperTokenId>,
}

// Vocabulary only. No chat history, approval phrase or tool request is passed to Whisper.
const SHORT_REPLY_VOCABULARY: &str =
    "Ja. Nein. Stopp. Eins, zwei, drei, vier, fünf, sechs, sieben, acht, neun, zehn.";

fn short_german_reply(conversation: bool, language: Option<&str>, samples: usize) -> bool {
    conversation && language == Some("de") && samples <= 19_200 // 1.2 s, including trailing silence
}

fn decoder_threads(available: usize, conversation: bool) -> i32 {
    // Scale beyond four workers on larger machines while leaving time for
    // WebView audio capture and any still-running assistant response.
    let ceiling = if conversation {
        available.div_ceil(2).clamp(4, 8)
    } else {
        4
    };
    available.clamp(1, ceiling) as i32
}

fn audio_context_frames(samples: usize, timed_speech: bool) -> i32 {
    // Each encoder frame spans 20 ms of 16 kHz PCM. Leave room for Whisper's
    // end timestamp without encoding a full 30 s for every short turn.
    let (minimum, padding) = if timed_speech { (320, 96) } else { (256, 64) };
    let frames = samples.div_ceil(320) + padding;
    (frames.div_ceil(64) * 64).clamp(minimum, 1500) as i32
}

/// Check unpadded 20 ms frames before prompting. A steady tone or a fan
/// followed by silence can otherwise produce a plausible one-word reply.
fn has_speech_energy(samples: &[f32]) -> bool {
    let (frames, _) = samples.as_chunks::<320>();
    let mut levels: Vec<f32> = frames
        .iter()
        .filter_map(|frame| {
            let mean = frame.iter().sum::<f32>() / 320.0;
            let energy = frame.iter().map(|x| (x - mean).powi(2)).sum::<f32>();
            (energy > 320.0 * 0.008_f32.powi(2)
                && frame
                    .windows(2)
                    .filter(|p| (p[0] > mean) != (p[1] > mean))
                    .count()
                    < 125)
                .then_some(energy)
        })
        .collect();
    if levels.len() < 3 {
        return false;
    }
    // Measure modulation only within active frames, so trailing silence and
    // isolated peaks cannot make a steady input look like speech.
    levels.sort_unstable_by(f32::total_cmp);
    let trim = levels.len() / 10;
    levels[levels.len() - 1 - trim] > levels[trim] * 1.6_f32.powi(2)
}

/// Reject an echoed vocabulary list rather than presenting a synthetic reply.
fn echoes_vocabulary(text: &str) -> bool {
    let words: Vec<_> = text
        .split(|c: char| !c.is_alphanumeric())
        .filter(|word| !word.is_empty())
        .map(str::to_lowercase)
        .collect();
    let vocabulary = SHORT_REPLY_VOCABULARY
        .to_lowercase()
        .replace(['.', ','], "");
    words
        .windows(5)
        .any(|run| vocabulary.contains(&run.join(" ")))
}

/// Cache both model and decoder buffers. Repeated live snapshots allocate neither a model nor a process.
pub(super) fn transcribe(
    path: &Path,
    payload: LocalSttPayload,
) -> Result<LocalSttResponse, String> {
    static DECODER: OnceLock<Mutex<Option<Decoder>>> = OnceLock::new();
    let cancellation = crate::commands::owned_processes::CancellationToken::capture()?;
    let mut samples = decode_audio(&payload)?;
    if samples.is_empty() || (payload.conversation && !has_speech_energy(&samples)) {
        return Ok(LocalSttResponse {
            text: String::new(),
        });
    }
    // Whisper requires at least one second; preserve short utterances with silent padding.
    samples.resize(samples.len().max(16_000), 0.0);
    let language = language_code(payload.language.as_deref())?;
    let mut cache = DECODER
        .get_or_init(|| Mutex::new(None))
        .lock()
        .map_err(|_| structured_error("stt_lock", "Spracherkennung ist nicht verfügbar."))?;
    cancellation.check()?;
    if cache.as_ref().is_none_or(|loaded| loaded.path != path) {
        let mut options = WhisperContextParameters::default();
        options.use_gpu(false); // Works on Linux without CUDA/driver installation.
        let context = WhisperContext::new_with_params(path, options)
            .map_err(|e| structured_error("whisper_load", &e.to_string()))?;
        let state = context
            .create_state()
            .map_err(|e| structured_error("whisper_state", &e.to_string()))?;
        *cache = Some(Decoder {
            path: path.to_path_buf(),
            state,
            short_reply_tokens: context
                .tokenize(SHORT_REPLY_VOCABULARY, 128)
                .unwrap_or_default(),
        });
    }
    cancellation.check()?;
    let decoder = cache.as_mut().expect("loaded decoder");
    let state = &mut decoder.state;
    let mut params = FullParams::new(SamplingStrategy::Greedy { best_of: 1 });
    let available = std::thread::available_parallelism().map_or(2, |n| n.get());
    params.set_n_threads(decoder_threads(available, payload.conversation));
    params.set_print_progress(false);
    params.set_print_special(false);
    params.set_print_realtime(false);
    params.set_print_timestamps(false);
    let short_reply = short_german_reply(payload.conversation, language.as_deref(), samples.len());
    // With no timestamps the greedy decoder sometimes loops until its token
    // limit. Let it detect the end of multi-word speech, but return the
    // complete window once. Isolated German replies work better without it.
    let timed_speech = payload.conversation && !short_reply;
    params.set_no_timestamps(!timed_speech);
    params.set_single_segment(payload.conversation);
    params.set_no_context(true); // Each snapshot replaces a hypothesis; never carry the previous snapshot twice.
    params.set_audio_ctx(audio_context_frames(samples.len(), timed_speech));
    params.set_translate(false);
    params.set_language(language.as_deref());
    params.set_temperature_inc(0.0); // Avoid repeated temperature fallback passes during dictation.
    if short_reply && !decoder.short_reply_tokens.is_empty() {
        // The small German model confuses "Nein" with "9" in isolated audio.
        // Keep full decoding for longer statements, previews and normal dictation.
        params.set_tokens(&decoder.short_reply_tokens);
        params.set_max_tokens(26);
    }
    let mut abort = AbortCheck {
        cancellation: cancellation.clone(),
        started: Instant::now(),
    };
    // whisper-rs 0.16's safe adapter boxes a trait object but casts it back to F.
    // Use the C API with an explicit, correctly typed lifetime instead.
    unsafe {
        params.set_abort_callback(Some(should_abort));
        params.set_abort_callback_user_data((&mut abort as *mut AbortCheck).cast());
    }
    let result = state.full(params, &samples);
    cancellation.check()?;
    result.map_err(|e| structured_error("whisper_infer", &e.to_string()))?;
    let mut text = String::new();
    for segment in state.as_iter() {
        if short_reply && segment.no_speech_probability() >= 0.6 {
            continue;
        }
        text.push_str(
            &segment
                .to_str_lossy()
                .map_err(|e| structured_error("whisper_text", &e.to_string()))?,
        );
        text.push(' ');
    }
    let text = filter_recognizer_output(text.trim());
    Ok(LocalSttResponse {
        text: if short_reply && echoes_vocabulary(&text) {
            String::new()
        } else {
            text
        },
    })
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn conversation_workers_are_bounded_and_dictation_is_unchanged() {
        for (available, expected) in [(1, 1), (2, 2), (4, 4), (8, 4), (12, 6), (20, 8), (64, 8)] {
            assert_eq!(decoder_threads(available, true), expected);
            assert_eq!(decoder_threads(available, false), available.min(4) as i32);
        }
    }

    #[test]
    fn audio_context_covers_the_entire_window_in_both_modes() {
        assert_eq!(audio_context_frames(19_200, false), 256);
        assert_eq!(audio_context_frames(19_201, true), 320);
        assert_eq!(audio_context_frames(16_000 * 7, true), 448);
        assert_eq!(audio_context_frames(16_000 * 15, true), 896);
        assert_eq!(audio_context_frames(16_000 * 30, true), 1500);
        for frames in 50_usize..=1500 {
            let samples = 320 * frames;
            let previous = ((frames + 64).div_ceil(64) * 64).clamp(256, 1500);
            assert_eq!(audio_context_frames(samples, false), previous as i32);
            assert!((frames as i32..=1500).contains(&audio_context_frames(samples, true)));
        }
    }

    #[test]
    fn short_reply_hint_is_opt_in_german_only_and_bounded() {
        let legacy: LocalSttPayload =
            serde_json::from_str(r#"{"base64":"","language":"de"}"#).unwrap();
        assert!(!legacy.conversation);
        assert!(!short_german_reply(legacy.conversation, Some("de"), 16_000));
        assert!(!short_german_reply(true, Some("en"), 16_000));
        assert!(!short_german_reply(true, None, 16_000));
        assert!(short_german_reply(true, Some("de"), 19_200));
        assert!(!short_german_reply(true, Some("de"), 19_201));
        assert!(echoes_vocabulary(SHORT_REPLY_VOCABULARY));
        assert!(echoes_vocabulary("ZWEI, drei vier fünf sechs"));
        assert!(!echoes_vocabulary("Nein. Freitag."));
        assert!(!echoes_vocabulary("Fünf."));
    }

    #[test]
    fn no_conversation_hypothesis_on_silence_click_or_broadband_noise() {
        let mut silence = vec![0.0; 16_000];
        assert!(!has_speech_energy(&silence));
        silence[800] = 0.9;
        assert!(!has_speech_energy(&silence));
        assert!(!has_speech_energy(&[0.1; 16_000]));
        let noise = [-0.1, 0.1].repeat(8_000);
        assert!(!has_speech_energy(&noise));
        let voiced: Vec<_> = (0..1600)
            .map(|i| (i as f32 * 0.08).sin() * (0.03 + i as f32 / 16_000.0))
            .collect();
        assert!(has_speech_energy(&voiced));
    }

    #[test]
    fn no_short_reply_to_hum_beeps_repeated_clicks_or_filtered_noise() {
        for hz in [50.0, 100.0, 120.0, 440.0] {
            let mut tone = vec![0.0; 16_000];
            for (i, sample) in tone[113..8_120].iter_mut().enumerate() {
                *sample = 0.08 * (std::f32::consts::TAU * hz * i as f32 / 16_000.0).sin();
            }
            assert!(!has_speech_energy(&tone));
        }
        let mut clicks = vec![0.0; 16_000];
        for chunk in clicks[..8_000].chunks_mut(800) {
            chunk[..5].fill(0.6);
        }
        assert!(!has_speech_energy(&clicks));
        let mut noise = vec![0.0; 16_000];
        let mut seed = 991_u32;
        let mut low = 0.0;
        for sample in &mut noise[..8_000] {
            seed = seed.wrapping_mul(1_664_525).wrapping_add(1_013_904_223);
            low = 0.82 * low + (seed as f32 / 2_147_483_648.0 - 1.0) * 0.04;
            *sample = low;
        }
        assert!(!has_speech_energy(&noise));
    }

    #[test]
    fn silent_dialog_returns_empty_without_loading_or_prompting_whisper() {
        let mut bytes = Cursor::new(Vec::new());
        let mut writer = hound::WavWriter::new(
            &mut bytes,
            hound::WavSpec {
                channels: 1,
                sample_rate: 16_000,
                bits_per_sample: 16,
                sample_format: hound::SampleFormat::Int,
            },
        )
        .unwrap();
        for _ in 0..16_000 {
            writer.write_sample(0_i16).unwrap();
        }
        writer.finalize().unwrap();
        let reply = transcribe(
            Path::new("not-a-model"),
            LocalSttPayload {
                base64: base64::engine::general_purpose::STANDARD.encode(bytes.into_inner()),
                language: Some("de".into()),
                conversation: true,
            },
        )
        .unwrap();
        assert!(reply.text.is_empty());
    }

    #[test]
    fn normalizes_regional_languages_and_rejects_unknown_codes() {
        assert_eq!(language_code(Some("de-DE")).unwrap(), Some("de".into()));
        assert_eq!(language_code(Some("en_US")).unwrap(), Some("en".into()));
        assert_eq!(language_code(Some("auto")).unwrap(), None);
        assert!(language_code(Some("invalid")).is_err());
    }

    #[test]
    fn rejects_wrong_audio_format_before_loading_the_model() {
        for (channels, sample_rate) in [(2, 16_000), (1, 48_000)] {
            let mut bytes = Cursor::new(Vec::new());
            let writer = hound::WavWriter::new(
                &mut bytes,
                hound::WavSpec {
                    channels,
                    sample_rate,
                    bits_per_sample: 16,
                    sample_format: hound::SampleFormat::Int,
                },
            )
            .unwrap();
            writer.finalize().unwrap();
            let payload = LocalSttPayload {
                base64: base64::engine::general_purpose::STANDARD.encode(bytes.into_inner()),
                language: None,
                conversation: false,
            };
            assert!(decode_audio(&payload)
                .unwrap_err()
                .contains("stt_audio_format"));
        }
    }

    #[test]
    fn missing_or_truncated_model_is_not_ready() {
        let root = std::env::temp_dir().join(format!("luczor-model-test-{}", uuid::Uuid::new_v4()));
        assert!(verified_model(&root)
            .unwrap_err()
            .contains("bundled_stt_missing"));
        std::fs::create_dir_all(&root).unwrap();
        std::fs::write(root.join(model().file), b"partial download").unwrap();
        assert!(verified_model(&root)
            .unwrap_err()
            .contains("bundled_stt_invalid"));
        std::fs::remove_file(root.join(model().file)).unwrap();
        std::fs::remove_dir(root).unwrap();
    }

    #[test]
    #[ignore = "requires the prepared bundled model; no microphone or network"]
    fn conversation_short_replies_offline() {
        let project = Path::new(env!("CARGO_MANIFEST_DIR"));
        let model = verified_model(&project.join("../../.lmzdev/artifacts/runtime/voice")).unwrap();
        let fixtures = project.join("../tests/fixtures/conversation-audio");
        for (file, expected) in [
            ("fuenf", "fünf"),
            ("nein", "nein"),
            ("stopp", "stopp"),
            ("ja", "ja"),
            ("warum", "warum"),
        ] {
            let bytes = std::fs::read(fixtures.join(format!("{file}.wav"))).unwrap();
            let start = Instant::now();
            let reply = transcribe(
                &model,
                LocalSttPayload {
                    base64: base64::engine::general_purpose::STANDARD.encode(bytes),
                    language: Some("de-DE".into()),
                    conversation: true,
                },
            )
            .unwrap();
            println!("{file}: {:?}: {}", start.elapsed(), reply.text);
            assert_eq!(
                reply
                    .text
                    .trim_matches(|c: char| !c.is_alphabetic())
                    .to_lowercase(),
                expected
            );
        }
    }

    #[test]
    #[ignore = "requires the prepared bundled model; no microphone or network"]
    fn bundled_whisper_recognizes_german_offline() {
        let root =
            Path::new(env!("CARGO_MANIFEST_DIR")).join("../../.lmzdev/artifacts/runtime/voice");
        let path = verified_model(&root).unwrap();
        let fixture = Path::new(env!("CARGO_MANIFEST_DIR"))
            .join("../tests/fixtures/audio-triggers/close.wav");
        let mut input = hound::WavReader::open(fixture).unwrap();
        let rate = input.spec().sample_rate as usize;
        let pcm: Vec<i16> = input.samples().map(Result::unwrap).collect();
        let mut bytes = Cursor::new(Vec::new());
        let mut writer = hound::WavWriter::new(
            &mut bytes,
            hound::WavSpec {
                channels: 1,
                sample_rate: 16_000,
                bits_per_sample: 16,
                sample_format: hound::SampleFormat::Int,
            },
        )
        .unwrap();
        for n in 0..pcm.len() * 16_000 / rate {
            writer.write_sample(pcm[n * rate / 16_000]).unwrap();
        }
        writer.finalize().unwrap();
        let audio = base64::engine::general_purpose::STANDARD.encode(bytes.into_inner());
        for attempt in 0..2 {
            let start = Instant::now();
            let result = transcribe(
                &path,
                LocalSttPayload {
                    base64: audio.clone(),
                    language: Some("de-DE".into()),
                    conversation: false,
                },
            )
            .unwrap();
            println!(
                "offline German STT attempt {attempt}: {:?}: {}",
                start.elapsed(),
                result.text
            );
            assert!(
                result.text.to_lowercase().contains("auftrag"),
                "{}",
                result.text
            );
            assert!(
                result.text.to_lowercase().contains("beenden"),
                "{}",
                result.text
            );
        }
    }
}
