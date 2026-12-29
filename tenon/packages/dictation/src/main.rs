mod audio;
mod duck;
mod language;
mod voice;
mod wake;

use std::io::{BufRead, Write};
use std::path::{Path, PathBuf};
use std::sync::atomic::{AtomicBool, AtomicU64, Ordering};
use std::sync::mpsc::{channel, Receiver, RecvTimeoutError, Sender};
use std::sync::{Arc, Mutex};
use std::time::{Duration, Instant};

use handy_recorder::{
    list_input_devices, AudioChunk, Error as RecorderError, ErrorKind, Recorder, RecorderConfig,
    Sink,
};
use serde_json::{json, Value};
use transcribe_cpp::{CancelToken, Model, RunOptions, Session};

use audio::{LevelSink, SharedSamples, WakeFeed, SAMPLE_RATE};

const PREVIEW_EVERY: Duration = Duration::from_millis(1200);
const LIVE_PREVIEW_EVERY: Duration = Duration::from_millis(450);
const DUCKING_TAKES: Duration = Duration::from_millis(700);
const WHO_EVERY: Duration = Duration::from_millis(400);
const FED_CHUNK: usize = 480;
const PREVIEW_MIN_SAMPLES: usize = 12_800;
const PREVIEW_MAX_SAMPLES: usize = 28 * 16_000;
const DEVICE_POLL: Duration = Duration::from_millis(1_200);
const UNLOAD_AFTER: Duration = Duration::from_secs(10 * 60);
const IDLE_CHECK: Duration = Duration::from_secs(30);

enum Incoming {
    Line(String),
    Failed {
        generation: u64,
        error: RecorderError,
    },
    Eof,
}

#[derive(Clone)]
pub struct Events(Arc<Mutex<std::io::Stdout>>);

impl Events {
    pub fn send(&self, event: Value) {
        let mut out = self
            .0
            .lock()
            .unwrap_or_else(|poisoned| poisoned.into_inner());
        let _ = writeln!(out, "{event}").and_then(|_| out.flush());
    }

    fn error(&self, id: Option<&str>, code: &str, message: impl Into<String>) {
        let mut event = json!({ "type": "error", "code": code, "message": message.into() });
        if let Some(id) = id {
            event["id"] = json!(id);
        }
        self.send(event);
    }
}

type SharedDuck = Arc<Mutex<Option<duck::Ducked>>>;
type SharedSession = Arc<Mutex<Option<Session>>>;

enum Capture {
    Microphone(Recorder<LevelSink>),
    Fed(LevelSink),
}

impl Capture {
    fn end(self) -> Result<Vec<f32>, (&'static str, String)> {
        match self {
            Self::Fed(sink) => Ok(sink.into_samples()),
            Self::Microphone(recorder) => recorder
                .stop()
                .map(|stopped| stopped.sink.into_samples())
                .map_err(|error| (microphone_code(error.kind()), error.to_string())),
        }
    }
}

struct StartOptions {
    language: Option<String>,
    duck: bool,
    mine: bool,
    fed: bool,
    device: Option<String>,
}

struct Engine {
    events: Events,
    session: SharedSession,
    model: Option<PathBuf>,
    used: Instant,
    recorder: Option<Capture>,
    languages: Arc<Vec<String>>,
    language: Option<String>,
    preview: Option<CancelToken>,
    waking: bool,
    ducked: SharedDuck,
    owner: Option<Arc<voice::Owner>>,
    only_owner: bool,
    inbox: Sender<Incoming>,
    start_id: Option<String>,
    testing: Option<String>,
    generation: u64,
    watching: Arc<AtomicU64>,
}

fn main() {
    let events = Events(Arc::new(Mutex::new(std::io::stdout())));
    let (inbox, messages) = channel::<Incoming>();
    let lines = inbox.clone();
    std::thread::spawn(move || {
        for line in std::io::stdin().lock().lines() {
            let Ok(line) = line else { break };
            if line.trim().is_empty() {
                continue;
            }
            if lines.send(Incoming::Line(line)).is_err() {
                return;
            }
        }
        let _ = lines.send(Incoming::Eof);
    });
    let mut engine = Engine {
        events: events.clone(),
        session: Arc::new(Mutex::new(None)),
        model: None,
        used: Instant::now(),
        recorder: None,
        languages: Arc::new(Vec::new()),
        language: None,
        preview: None,
        waking: false,
        ducked: Arc::new(Mutex::new(None)),
        owner: None,
        only_owner: false,
        inbox,
        start_id: None,
        testing: None,
        generation: 0,
        watching: Arc::new(AtomicU64::new(0)),
    };
    events.send(json!({ "type": "ready" }));

    loop {
        match messages.recv_timeout(IDLE_CHECK) {
            Ok(Incoming::Line(line)) => {
                engine.used = Instant::now();
                engine.handle(&line);
            }
            Ok(Incoming::Failed { generation, error }) => engine.device_failed(generation, error),
            Ok(Incoming::Eof) | Err(RecvTimeoutError::Disconnected) => break,
            Err(RecvTimeoutError::Timeout) => engine.unload_if_idle(),
        }
    }
}

impl Engine {
    fn handle(&mut self, line: &str) {
        let line = line.trim_start_matches('\u{feff}');
        let Ok(request) = serde_json::from_str::<Value>(line) else {
            return self
                .events
                .error(None, "bad_request", "Request is not a JSON object");
        };
        let id = request.get("id").and_then(Value::as_str).map(str::to_owned);
        let id = id.as_deref();
        match request.get("type").and_then(Value::as_str) {
            Some("load") => match request.get("model").and_then(Value::as_str) {
                Some(path) => self.load(id, path),
                None => self
                    .events
                    .error(id, "bad_request", "load needs a model path"),
            },
            Some("start") => self.start(
                id,
                StartOptions {
                    language: request
                        .get("language")
                        .and_then(Value::as_str)
                        .map(str::to_owned),
                    duck: request.get("duck").and_then(Value::as_bool) == Some(true),
                    mine: request.get("mine").and_then(Value::as_bool) == Some(true),
                    fed: request.get("fed").and_then(Value::as_bool) == Some(true),
                    device: request
                        .get("device")
                        .and_then(Value::as_str)
                        .map(str::to_owned),
                },
            ),
            Some("audio") => self.feed(&request),
            Some("wake") => match request.get("model").and_then(Value::as_str) {
                Some(path) => self.wake(
                    id,
                    PathBuf::from(path),
                    request
                        .get("language")
                        .and_then(Value::as_str)
                        .map(str::to_owned),
                    request
                        .get("device")
                        .and_then(Value::as_str)
                        .map(str::to_owned),
                ),
                None => self
                    .events
                    .error(id, "bad_request", "wake needs a model folder"),
            },
            Some("unload") => self.unload(id),
            Some("stop") => self.stop(id),
            Some("devices") => self.devices(id),
            Some("test") => self.test(
                id,
                request
                    .get("device")
                    .and_then(Value::as_str)
                    .map(str::to_owned),
            ),
            Some("test_stop") => self.stop_test(id),
            Some("cancel") => self.cancel(),
            Some("voice") => self.know_voice(id, &request),
            Some("learn") => match request.get("model").and_then(Value::as_str) {
                Some(path) => self.learn(id, PathBuf::from(path)),
                None => self
                    .events
                    .error(id, "bad_request", "learn needs a voice model"),
            },
            Some("transcribe_file") => match request.get("path").and_then(Value::as_str) {
                Some(path) => self.transcribe_file(id, path),
                None => self
                    .events
                    .error(id, "bad_request", "transcribe_file needs a path"),
            },
            Some(other) => {
                self.events
                    .error(id, "bad_request", format!("Unknown request type {other}"))
            }
            None => self.events.error(id, "bad_request", "Request has no type"),
        }
    }

    fn load(&mut self, id: Option<&str>, path: &str) {
        let loaded = Model::load(path).and_then(|model| {
            let languages = model
                .capabilities()
                .map(|caps| caps.languages)
                .unwrap_or_default();
            model.session().map(|session| (session, languages))
        });
        match loaded {
            Ok((session, languages)) => {
                self.model = Some(PathBuf::from(path));
                *self.session.lock().unwrap_or_else(|p| p.into_inner()) = Some(session);
                self.languages = Arc::new(languages);
                self.events.send(json!({ "type": "ready" }));
            }
            Err(error) => self.events.error(id, "load_failed", error.to_string()),
        }
    }

    fn has_model(&self) -> bool {
        self.model.is_some()
    }

    fn unload_if_idle(&mut self) {
        if !idle_enough(self.used.elapsed(), self.recorder.is_some()) {
            return;
        }
        if let Ok(mut session) = self.session.try_lock() {
            session.take();
        }
    }

    fn unload(&mut self, id: Option<&str>) {
        if self.recorder.is_some() {
            return self
                .events
                .error(id, "already_recording", "Already recording");
        }
        self.session
            .lock()
            .unwrap_or_else(|p| p.into_inner())
            .take();
        let mut event = json!({ "type": "unloaded" });
        if let Some(id) = id {
            event["id"] = json!(id);
        }
        self.events.send(event);
    }

    fn warm_up(&self) {
        let session = self.session.clone();
        let model = self.model.clone();
        std::thread::spawn(move || {
            revive(
                &mut session.lock().unwrap_or_else(|p| p.into_inner()),
                model.as_deref(),
            );
        });
    }

    fn start(&mut self, id: Option<&str>, options: StartOptions) {
        if self.recorder.is_some() {
            return self
                .events
                .error(id, "already_recording", "Already recording");
        }
        self.language = options.language;
        self.waking = false;
        self.testing = None;
        if !self.has_model() {
            return self
                .events
                .error(id, "no_model", "No speech model is loaded");
        }
        self.warm_up();
        if options.duck && duck::others_are_playing() {
            duck_others(&self.ducked);
            std::thread::sleep(DUCKING_TAKES);
        }
        let sink = LevelSink::new(self.events.clone());
        let samples = sink.shared();
        let someone_else = sink.someone_else();
        self.only_owner = options.mine;
        self.start_id = id.map(str::to_owned);
        let recording = if options.fed {
            self.recorder = Some(Capture::Fed(sink));
            true
        } else {
            self.record(id, sink, options.device)
        };
        if !recording {
            self.start_id = None;
            stop_ducking(&self.ducked);
        } else {
            let stopped = CancelToken::new();
            self.preview(options.fed)
                .start(samples.clone(), stopped.clone());
            if let Some(owner) = self.owner.clone().filter(|_| options.mine) {
                follow_voice(owner, samples, someone_else, stopped.clone());
            }
            self.preview = Some(stopped);
        }
    }

    fn record(&mut self, id: Option<&str>, sink: LevelSink, device: Option<String>) -> bool {
        let inbox = self.inbox.clone();
        self.generation += 1;
        let generation = self.generation;
        self.watching.fetch_add(1, Ordering::AcqRel);
        let opened = Recorder::open_with_failure_handler(speech_config(device), move |error| {
            let _ = inbox.send(Incoming::Failed { generation, error });
        });
        let recorder = match opened {
            Ok(recorder) => recorder,
            Err(error) => {
                self.events
                    .error(id, microphone_code(error.kind()), error.to_string());
                return false;
            }
        };
        if let Err(error) = recorder.start(sink) {
            self.events.error(
                id,
                microphone_code(error.error.kind()),
                error.error.to_string(),
            );
            return false;
        }
        self.recorder = Some(Capture::Microphone(recorder));
        true
    }

    fn devices(&self, id: Option<&str>) {
        match list_input_devices() {
            Ok(devices) => {
                let default = devices
                    .iter()
                    .find(|device| device.is_default && !device.is_monitor)
                    .map(|device| device.name.clone());
                let listed: Vec<Value> = devices
                    .into_iter()
                    .filter(|device| !device.is_monitor)
                    .map(|device| json!({ "id": device.id, "name": device.name, "default": device.is_default }))
                    .collect();
                let mut event = json!({ "type": "devices", "devices": listed });
                if let Some(id) = id {
                    event["id"] = json!(id);
                }
                if let Some(default) = default {
                    event["default"] = json!(default);
                }
                self.events.send(event);
            }
            Err(error) => self
                .events
                .error(id, microphone_code(error.kind()), error.to_string()),
        }
    }

    fn test(&mut self, id: Option<&str>, device: Option<String>) {
        if self.recorder.is_some() {
            return self
                .events
                .error(id, "already_recording", "Already recording");
        }
        let Some(request) = id else {
            return self.events.error(None, "bad_request", "test needs an id");
        };
        let sink = LevelSink::new(self.events.clone());
        self.waking = false;
        self.start_id = None;
        self.testing = Some(request.to_owned());
        if !self.record(Some(request), sink, device) {
            self.testing = None;
            return;
        }
        let name = match self.recorder.as_ref() {
            Some(Capture::Microphone(recorder)) => Some(recorder.info().device.name.clone()),
            _ => None,
        };
        let mut event = json!({ "type": "test", "id": request });
        if let Some(name) = name {
            event["name"] = json!(name);
        }
        self.events.send(event);
    }

    fn stop_test(&mut self, id: Option<&str>) {
        self.testing = None;
        if let Some(recorder) = self.recorder.take() {
            let _ = recorder.end();
        }
        let mut event = json!({ "type": "test_stopped" });
        if let Some(id) = id {
            event["id"] = json!(id);
        }
        self.events.send(event);
    }

    fn device_failed(&mut self, generation: u64, error: RecorderError) {
        if generation != self.generation || self.recorder.is_none() {
            return;
        }
        let code = microphone_code(error.kind());
        let message = error.to_string();
        let name = error.device().map(|device| device.name.clone());
        self.stop_preview();
        stop_ducking(&self.ducked);
        let recorder = self.recorder.take();
        let stopped = recorder.map(Capture::end);
        self.watch_for_device();
        let mut event = json!({ "type": "device", "state": "lost" });
        if let Some(name) = name {
            event["name"] = json!(name);
        }
        self.events.send(event);
        let testing = self.testing.take();
        let waking = std::mem::take(&mut self.waking);
        let mine = std::mem::take(&mut self.only_owner);
        let start_id = self.start_id.take();
        if let Some(id) = testing {
            return self.events.error(Some(&id), code, message);
        }
        if start_id.is_none() {
            return self.events.error(None, code, message);
        }
        match stopped {
            Some(Ok(samples)) => {
                let owner = self.owner.clone().filter(|_| mine);
                self.transcribe(start_id.as_deref(), samples, waking, owner);
            }
            _ => self.events.error(start_id.as_deref(), code, message),
        }
    }

    fn watch_for_device(&self) {
        let token = self.watching.fetch_add(1, Ordering::AcqRel) + 1;
        let watching = self.watching.clone();
        let events = self.events.clone();
        std::thread::spawn(move || loop {
            std::thread::sleep(DEVICE_POLL);
            if watching.load(Ordering::Acquire) != token {
                return;
            }
            let Ok(devices) = list_input_devices() else {
                continue;
            };
            let Some(default) = devices
                .into_iter()
                .find(|device| device.is_default && !device.is_monitor)
            else {
                continue;
            };
            if watching
                .compare_exchange(token, token + 1, Ordering::AcqRel, Ordering::Acquire)
                .is_err()
            {
                return;
            }
            events.send(json!({ "type": "device", "state": "back", "name": default.name }));
            return;
        });
    }

    fn feed(&mut self, request: &Value) {
        let Some(Capture::Fed(sink)) = self.recorder.as_mut() else {
            return;
        };
        let samples: Vec<f32> = request
            .get("samples")
            .and_then(Value::as_array)
            .map(|values| {
                values
                    .iter()
                    .filter_map(Value::as_i64)
                    .map(|value| (value as f32 / 32_768.0).clamp(-1.0, 1.0))
                    .collect()
            })
            .unwrap_or_default();
        for chunk in samples.chunks(FED_CHUNK) {
            sink.process_chunk(AudioChunk {
                samples: chunk,
                sample_rate: SAMPLE_RATE,
                channels: 1,
                valid_frames: chunk.len(),
            });
        }
    }

    fn preview(&self, live: bool) -> Preview {
        Preview {
            events: self.events.clone(),
            session: self.session.clone(),
            options: self.run_options(),
            every: if live {
                LIVE_PREVIEW_EVERY
            } else {
                PREVIEW_EVERY
            },
            woken: false,
        }
    }

    fn wake(
        &mut self,
        id: Option<&str>,
        folder: PathBuf,
        language: Option<String>,
        device: Option<String>,
    ) {
        if self.recorder.is_some() {
            return self
                .events
                .error(id, "already_recording", "Already recording");
        }
        if !self.has_model() {
            return self
                .events
                .error(id, "no_model", "No speech model is loaded");
        }
        let Some(detector) = wake::Detector::open(&folder) else {
            return self
                .events
                .error(id, "wake_failed", "The wake word model did not load");
        };
        self.warm_up();
        self.language = language;
        let waiting = Arc::new(AtomicBool::new(true));
        let (audio, heard) = channel();
        let sink = LevelSink::waiting_for_name(
            self.events.clone(),
            WakeFeed {
                waiting: waiting.clone(),
                audio,
            },
        );
        let samples = sink.shared();
        let someone_else = sink.someone_else();
        self.start_id = None;
        self.testing = None;
        if !self.record(id, sink, device) {
            return;
        }
        self.waking = true;
        self.only_owner = true;
        self.events.send(json!({ "type": "waiting", "id": id }));
        let stopped = CancelToken::new();
        self.preview = Some(stopped.clone());
        self.wait_for_name(detector, heard, samples, waiting, stopped, someone_else);
    }

    fn wait_for_name(
        &self,
        mut detector: wake::Detector,
        heard: Receiver<Vec<f32>>,
        samples: SharedSamples,
        waiting: Arc<AtomicBool>,
        stopped: CancelToken,
        someone_else: Arc<AtomicBool>,
    ) {
        let events = self.events.clone();
        let session = self.session.clone();
        let path = self.model.clone();
        let ducked = self.ducked.clone();
        let owner = self.owner.clone();
        let options = language::run_options(Some("en"), &self.languages);
        let preview = Preview {
            woken: true,
            ..self.preview(true)
        };
        std::thread::spawn(move || {
            while let Ok(audio) = heard.recv() {
                if stopped.is_cancelled() {
                    return;
                }
                let Some(sounded) = detector.feed(&audio) else {
                    continue;
                };
                let mut late = 0;
                while late < wake::LAST_SOUND_SAMPLES {
                    let Ok(audio) = heard.recv() else {
                        return;
                    };
                    late += audio.len();
                }
                let clip = {
                    let kept = samples.lock().unwrap_or_else(|p| p.into_inner());
                    kept[kept.len().saturating_sub(wake::CHECK_SAMPLES)..].to_vec()
                };
                let more = {
                    let mut guard = session.lock().unwrap_or_else(|p| p.into_inner());
                    revive(&mut guard, path.as_deref()).and_then(|model| {
                        wake::words_after_name(&clip, sounded, |part| {
                            let written = model.run(&audio::louder(part), &options).ok()?;
                            Some(written.text)
                        })
                    })
                };
                if stopped.is_cancelled() {
                    return;
                }
                let Some(more) = more else {
                    events.send(json!({ "type": "not_the_name" }));
                    continue;
                };
                if owner
                    .as_ref()
                    .is_some_and(|owner| !owner.said_the_name(&clip))
                {
                    events.send(json!({ "type": "not_the_owner" }));
                    continue;
                }
                let playing = duck::others_are_playing();
                if playing {
                    duck_others(&ducked);
                }
                if stopped.is_cancelled() {
                    return stop_ducking(&ducked);
                }
                let voice = audio::voice_level(&clip);
                let (quiet, more) = {
                    let mut kept = samples.lock().unwrap_or_else(|p| p.into_inner());
                    waiting.store(false, Ordering::Release);
                    let late: Vec<f32> = heard.try_iter().flatten().collect();
                    let earlier = kept.len().saturating_sub(clip.len() + late.len());
                    kept.drain(..earlier);
                    (
                        audio::quiet_ms(&kept),
                        more || audio::has_speech_as_loud_as(&late, voice),
                    )
                };
                if let Some(owner) = owner {
                    follow_voice(owner, samples.clone(), someone_else, stopped.clone());
                }
                events.send(json!({
                    "type": "woke",
                    "quiet_ms": quiet,
                    "more": more,
                    "voice": voice,
                    "ducked": playing,
                }));
                return preview.start(samples, stopped);
            }
        });
    }

    fn run_options(&self) -> RunOptions {
        language::run_options(self.language.as_deref(), &self.languages)
    }

    fn stop_preview(&mut self) {
        if let Some(token) = self.preview.take() {
            token.cancel();
        }
    }

    fn stop(&mut self, id: Option<&str>) {
        self.stop_preview();
        stop_ducking(&self.ducked);
        let Some(recorder) = self.recorder.take() else {
            return self.events.error(id, "not_recording", "Not recording");
        };
        self.start_id = None;
        self.testing = None;
        let samples = match recorder.end() {
            Ok(samples) => samples,
            Err((code, message)) => return self.events.error(id, code, message),
        };
        let waking = std::mem::take(&mut self.waking);
        let mine = std::mem::take(&mut self.only_owner);
        let owner = self.owner.clone().filter(|_| mine);
        self.transcribe(id, samples, waking, owner);
    }

    fn cancel(&mut self) {
        self.waking = false;
        self.start_id = None;
        self.testing = None;
        self.stop_preview();
        stop_ducking(&self.ducked);
        if let Some(recorder) = self.recorder.take() {
            let _ = recorder.end();
        }
    }

    fn transcribe_file(&mut self, id: Option<&str>, path: &str) {
        if !self.has_model() {
            return self
                .events
                .error(id, "no_model", "No speech model is loaded");
        }
        match audio::read_wav_16k_mono(path) {
            Ok(samples) => self.transcribe(id, samples, false, None),
            Err(message) => self.events.error(id, "bad_audio", message),
        }
    }

    fn know_voice(&mut self, id: Option<&str>, request: &Value) {
        let print: Vec<f32> = request
            .get("print")
            .and_then(Value::as_array)
            .map(|values| {
                values
                    .iter()
                    .filter_map(Value::as_f64)
                    .map(|v| v as f32)
                    .collect()
            })
            .unwrap_or_default();
        self.owner = None;
        if print.is_empty() {
            return;
        }
        let model = request
            .get("model")
            .and_then(Value::as_str)
            .unwrap_or_default();
        match voice::Voices::open(&PathBuf::from(model)) {
            Some(voices) => self.owner = Some(Arc::new(voice::Owner::new(voices, print))),
            None => self
                .events
                .error(id, "voice_failed", "The voice model did not load"),
        }
    }

    fn learn(&mut self, id: Option<&str>, model: PathBuf) {
        self.stop_preview();
        stop_ducking(&self.ducked);
        let Some(recorder) = self.recorder.take() else {
            return self.events.error(id, "not_recording", "Not recording");
        };
        self.start_id = None;
        self.testing = None;
        let samples = match recorder.end() {
            Ok(samples) => samples,
            Err((code, message)) => return self.events.error(id, code, message),
        };
        let Some(voices) = voice::Voices::open(&model) else {
            return self
                .events
                .error(id, "voice_failed", "The voice model did not load");
        };
        self.events
            .send(json!({ "type": "learnt", "id": id, "print": voices.learn(&samples) }));
    }

    fn transcribe(
        &self,
        id: Option<&str>,
        samples: Vec<f32>,
        woken: bool,
        owner: Option<Arc<voice::Owner>>,
    ) {
        let events = self.events.clone();
        let session = self.session.clone();
        let path = self.model.clone();
        let options = self.run_options();
        let id = id.map(str::to_owned);
        std::thread::spawn(move || {
            let own = owner
                .as_ref()
                .map_or(samples.as_slice(), |owner| owner.own_part(&samples));
            let speech = audio::trim_to_speech(own);
            if speech.is_empty() {
                return events.send(json!({ "type": "final", "id": id, "text": "" }));
            }
            let mut guard = session.lock().unwrap_or_else(|p| p.into_inner());
            let Some(session) = revive(&mut guard, path.as_deref()) else {
                return events.error(id.as_deref(), "no_model", "No speech model is loaded");
            };
            match session.run(speech, &options) {
                Ok(result) => {
                    let text = result.text.trim();
                    let text = match woken {
                        true => wake::without_name(text),
                        false => text,
                    };
                    events.send(json!({ "type": "final", "id": id, "text": text }))
                }
                Err(error) => events.error(id.as_deref(), "transcribe_failed", error.to_string()),
            }
        });
    }
}

struct Preview {
    events: Events,
    session: SharedSession,
    options: RunOptions,
    every: Duration,
    woken: bool,
}

impl Preview {
    fn start(self, samples: SharedSamples, token: CancelToken) {
        std::thread::spawn(move || {
            let mut last = String::new();
            let mut took = Duration::ZERO;
            loop {
                std::thread::sleep(self.every.max(took));
                if token.is_cancelled() {
                    return;
                }
                let clip = {
                    let all = samples.lock().unwrap_or_else(|p| p.into_inner());
                    all[all.len().saturating_sub(PREVIEW_MAX_SAMPLES)..].to_vec()
                };
                if clip.len() < PREVIEW_MIN_SAMPLES {
                    continue;
                }
                let speech = audio::trim_to_speech(&clip);
                if speech.is_empty() {
                    continue;
                }
                let Ok(mut guard) = self.session.try_lock() else {
                    continue;
                };
                let Some(model) = guard.as_mut() else {
                    continue;
                };
                model.set_cancel_token(&token);
                let began = Instant::now();
                let result = model.run(speech, &self.options);
                took = began.elapsed();
                model.clear_cancel_token();
                drop(guard);
                if token.is_cancelled() {
                    return;
                }
                let Ok(result) = result else { continue };
                let text = result.text.trim();
                let text = if self.woken {
                    wake::without_name(text)
                } else {
                    text
                };
                if text.is_empty() || text == last {
                    continue;
                }
                self.events.send(json!({ "type": "partial", "text": text }));
                last = text.to_owned();
            }
        });
    }
}

fn follow_voice(
    owner: Arc<voice::Owner>,
    samples: SharedSamples,
    someone_else: Arc<AtomicBool>,
    stopped: CancelToken,
) {
    std::thread::spawn(move || {
        while !stopped.is_cancelled() {
            let latest = {
                let all = samples.lock().unwrap_or_else(|p| p.into_inner());
                all[all.len().saturating_sub(voice::LISTEN_SAMPLES)..].to_vec()
            };
            someone_else.store(owner.is_someone_else(&latest), Ordering::Release);
            std::thread::sleep(WHO_EVERY);
        }
    });
}

fn idle_enough(idle: Duration, recording: bool) -> bool {
    !recording && idle >= UNLOAD_AFTER
}

fn revive<'a>(session: &'a mut Option<Session>, model: Option<&Path>) -> Option<&'a mut Session> {
    if session.is_none() {
        *session = model
            .and_then(|path| Model::load(path).ok())
            .and_then(|model| model.session().ok());
    }
    session.as_mut()
}

fn duck_others(ducked: &SharedDuck) {
    *ducked.lock().unwrap_or_else(|p| p.into_inner()) = Some(duck::others());
}

fn stop_ducking(ducked: &SharedDuck) {
    ducked.lock().unwrap_or_else(|p| p.into_inner()).take();
}

fn speech_config(device: Option<String>) -> RecorderConfig {
    let mut config = RecorderConfig::speech();
    config.device = device;
    config
}

fn microphone_code(kind: ErrorKind) -> &'static str {
    match kind {
        ErrorKind::PermissionDenied => "permission_denied",
        ErrorKind::DeviceUnavailable => "no_microphone",
        ErrorKind::DeviceBusy => "microphone_busy",
        ErrorKind::DeviceLost | ErrorKind::StreamInvalidated => "microphone_lost",
        _ => "microphone_failed",
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn the_model_is_dropped_only_after_ten_idle_minutes_without_a_recording() {
        assert!(!idle_enough(Duration::from_secs(599), false));
        assert!(idle_enough(Duration::from_secs(600), false));
        assert!(!idle_enough(Duration::from_secs(3_600), true));
    }

    #[test]
    fn a_lost_device_is_reported_as_microphone_lost() {
        assert_eq!(microphone_code(ErrorKind::DeviceLost), "microphone_lost");
        assert_eq!(
            microphone_code(ErrorKind::StreamInvalidated),
            "microphone_lost"
        );
        assert_eq!(
            microphone_code(ErrorKind::DeviceUnavailable),
            "no_microphone"
        );
        assert_eq!(microphone_code(ErrorKind::DeviceBusy), "microphone_busy");
        assert_eq!(
            microphone_code(ErrorKind::PermissionDenied),
            "permission_denied"
        );
    }
}
