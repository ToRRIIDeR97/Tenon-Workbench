use std::sync::atomic::{AtomicBool, Ordering};
use std::sync::mpsc::Sender;
use std::sync::{Arc, Mutex, OnceLock};

use handy_recorder::{AudioChunk, Sink};
use serde_json::json;

use crate::wake::KEEP_SAMPLES;
use crate::Events;

pub const SAMPLE_RATE: u32 = 16_000;
const VAD_FRAME: usize = 256;
const LEVEL_FRAME: usize = 480;
const VAD_THRESHOLD: f32 = 0.5;
const VAD_PADDING_FRAMES: usize = 15;
const LEVEL_EVERY_CHUNKS: u32 = 3;

pub const BAND_WINDOW: usize = 512;
pub const BAND_COUNT: usize = 24;
const BAND_LOW_HZ: f32 = 80.0;
const BAND_HIGH_HZ: f32 = 6_000.0;
const BAND_FLOOR_DB: f32 = 60.0;

const MOST_RECORDED_SAMPLES: usize = 31 * 60 * SAMPLE_RATE as usize;
const VOICE_PEAK: f32 = 0.4;
const MOST_GAIN: f32 = 15.0;
const PEAK_HALVES_AFTER: f32 = 2.0;
const VOICE_LASTS_CHUNKS: usize = 3;
const SAME_VOICE: f32 = 0.4;
const NEAR_VOICE: f32 = 0.3;
const LONGEST_GAP_FRAMES: usize = 12;

pub type SharedSamples = Arc<Mutex<Vec<f32>>>;

pub struct WakeFeed {
    pub waiting: Arc<AtomicBool>,
    pub audio: Sender<Vec<f32>>,
}

pub struct LevelSink {
    events: Events,
    someone_else: Arc<AtomicBool>,
    wake: Option<WakeFeed>,
    samples: SharedSamples,
    square_sum: f32,
    square_count: usize,
    chunks: u32,
}

impl LevelSink {
    pub fn new(events: Events) -> Self {
        Self {
            events,
            someone_else: Arc::new(AtomicBool::new(false)),
            wake: None,
            samples: Arc::new(Mutex::new(Vec::new())),
            square_sum: 0.0,
            square_count: 0,
            chunks: 0,
        }
    }

    pub fn waiting_for_name(events: Events, wake: WakeFeed) -> Self {
        Self {
            wake: Some(wake),
            ..Self::new(events)
        }
    }

    pub fn shared(&self) -> SharedSamples {
        self.samples.clone()
    }

    pub fn someone_else(&self) -> Arc<AtomicBool> {
        self.someone_else.clone()
    }

    pub fn into_samples(self) -> Vec<f32> {
        std::mem::take(&mut *self.samples.lock().unwrap_or_else(|p| p.into_inner()))
    }
}

impl Sink for LevelSink {
    fn process_chunk(&mut self, chunk: AudioChunk<'_>) {
        let real = &chunk.samples[..chunk.valid_frames * chunk.channels as usize];
        if let Some(wake) = &self.wake {
            if wake.waiting.load(Ordering::Acquire) {
                let mut samples = self.samples.lock().unwrap_or_else(|p| p.into_inner());
                samples.extend_from_slice(real);
                let extra = samples.len().saturating_sub(KEEP_SAMPLES);
                samples.drain(..extra);
                drop(samples);
                let _ = wake.audio.send(real.to_vec());
                return;
            }
        }
        let recent = {
            let mut samples = self.samples.lock().unwrap_or_else(|p| p.into_inner());
            record(&mut samples, real, MOST_RECORDED_SAMPLES);
            samples[samples.len().saturating_sub(BAND_WINDOW)..].to_vec()
        };
        let bands = frequency_bands(&recent, BAND_COUNT);
        let values: Vec<f32> = bands
            .iter()
            .map(|value| (value * 100.0).round() / 100.0)
            .collect();
        self.events
            .send(json!({ "type": "bands", "values": values }));
        self.square_sum += real.iter().map(|s| s * s).sum::<f32>();
        self.square_count += real.len();
        self.chunks += 1;
        if self.chunks % LEVEL_EVERY_CHUNKS != 0 || self.square_count == 0 {
            return;
        }
        let rms = (self.square_sum / self.square_count as f32).sqrt();
        self.square_sum = 0.0;
        self.square_count = 0;
        self.events.send(json!({
            "type": "level",
            "rms": (rms * 10_000.0).round() / 10_000.0,
            "other": self.someone_else.load(Ordering::Acquire),
        }));
    }
}

fn record(samples: &mut Vec<f32>, chunk: &[f32], most: usize) {
    let room = most.saturating_sub(samples.len()).min(chunk.len());
    samples.extend_from_slice(&chunk[..room]);
}

struct Spectrum {
    window: Vec<f32>,
    bands: Vec<Vec<f32>>,
}

impl Spectrum {
    fn new(n: usize, count: usize) -> Self {
        let size = n as f32;
        let window = (0..n)
            .map(|index| {
                0.5 - 0.5
                    * (2.0 * std::f32::consts::PI * index as f32 / (size - 1.0).max(1.0)).cos()
            })
            .collect();
        let bin = 16_000.0 / size;
        let ratio = BAND_HIGH_HZ / BAND_LOW_HZ;
        let bands = (0..count)
            .map(|band| {
                let low = BAND_LOW_HZ * ratio.powf(band as f32 / count as f32);
                let high = BAND_LOW_HZ * ratio.powf((band + 1) as f32 / count as f32);
                let mut coefficients = Vec::new();
                let mut frequency = low;
                loop {
                    coefficients.push(coefficient(frequency.min(high)));
                    frequency += bin;
                    if frequency > high {
                        break;
                    }
                }
                if band_is_narrow(low, high, bin) {
                    coefficients.push(coefficient((low + high) / 2.0));
                }
                coefficients
            })
            .collect();
        Self { window, bands }
    }

    fn measure(&self, samples: &[f32]) -> Vec<f32> {
        let windowed: Vec<f32> = samples
            .iter()
            .zip(&self.window)
            .map(|(sample, weight)| sample * weight)
            .collect();
        let size = self.window.len() as f32;
        self.bands
            .iter()
            .map(|coefficients| {
                let peak = coefficients
                    .iter()
                    .fold(0.0f32, |peak, c| peak.max(goertzel(&windowed, *c)));
                let magnitude = peak / (size / 4.0);
                if magnitude <= 0.0 {
                    return 0.0;
                }
                ((20.0 * magnitude.log10() + BAND_FLOOR_DB) / BAND_FLOOR_DB).clamp(0.0, 1.0)
            })
            .collect()
    }
}

pub fn frequency_bands(samples: &[f32], count: usize) -> Vec<f32> {
    static FULL: OnceLock<Spectrum> = OnceLock::new();
    let n = samples.len().min(BAND_WINDOW);
    if n == 0 {
        return vec![0.0; count];
    }
    let recent = &samples[samples.len() - n..];
    if n == BAND_WINDOW && count == BAND_COUNT {
        return FULL
            .get_or_init(|| Spectrum::new(BAND_WINDOW, BAND_COUNT))
            .measure(recent);
    }
    Spectrum::new(n, count).measure(recent)
}

fn band_is_narrow(low: f32, high: f32, bin: f32) -> bool {
    high - low < bin
}

fn coefficient(frequency: f32) -> f32 {
    2.0 * (2.0 * std::f32::consts::PI * frequency / 16_000.0).cos()
}

fn goertzel(windowed: &[f32], coefficient: f32) -> f32 {
    let (mut previous, mut before) = (0.0f32, 0.0f32);
    for sample in windowed {
        let current = sample + coefficient * previous - before;
        before = previous;
        previous = current;
    }
    (previous * previous + before * before - coefficient * previous * before)
        .max(0.0)
        .sqrt()
}

pub struct Leveller {
    recent: [f32; VOICE_LASTS_CHUNKS],
    peak: f32,
    gain: Option<f32>,
}

impl Leveller {
    pub fn new() -> Self {
        Self {
            recent: [0.0; VOICE_LASTS_CHUNKS],
            peak: 0.0,
            gain: None,
        }
    }

    pub fn level(&mut self, samples: &[f32]) -> Vec<f32> {
        let seconds = samples.len() as f32 / SAMPLE_RATE as f32;
        self.recent.rotate_left(1);
        self.recent[VOICE_LASTS_CHUNKS - 1] = peak_of(samples);
        self.peak = lasting_peak(&self.recent)
            .max(self.peak * 0.5f32.powf(seconds / PEAK_HALVES_AFTER))
            .max(VOICE_PEAK / MOST_GAIN);
        let gain = VOICE_PEAK / self.peak;
        let from = self.gain.map_or(gain, |last| last.min(gain));
        self.gain = Some(gain);
        let step = (gain - from) / samples.len().max(1) as f32;
        samples
            .iter()
            .enumerate()
            .map(|(index, sample)| (sample * (from + step * index as f32)).clamp(-1.0, 1.0))
            .collect()
    }
}

fn peak_of(samples: &[f32]) -> f32 {
    samples
        .iter()
        .fold(0.0, |peak, sample| peak.max(sample.abs()))
}

fn lasting_peak(peaks: &[f32]) -> f32 {
    peaks
        .windows(VOICE_LASTS_CHUNKS)
        .map(|near| near.iter().copied().fold(f32::INFINITY, f32::min))
        .fold(0.0, f32::max)
}

fn quiet_voice_gain(samples: &[f32]) -> f32 {
    let peaks: Vec<f32> = samples.chunks(LEVEL_FRAME).map(peak_of).collect();
    let peak = match peaks.len() < VOICE_LASTS_CHUNKS {
        true => peak_of(samples),
        false => lasting_peak(&peaks),
    };
    (VOICE_PEAK / peak.max(f32::MIN_POSITIVE)).clamp(1.0, MOST_GAIN)
}

pub fn louder(samples: &[f32]) -> Vec<f32> {
    let gain = quiet_voice_gain(samples);
    samples
        .iter()
        .map(|sample| (sample * gain).clamp(-1.0, 1.0))
        .collect()
}

fn voiced_frames(samples: &[f32]) -> Vec<usize> {
    let gain = quiet_voice_gain(samples);
    let mut detector = earshot::Detector::default_boxed();
    samples
        .chunks_exact(VAD_FRAME)
        .enumerate()
        .filter_map(|(index, frame)| {
            let clamped: Vec<f32> = frame.iter().map(|s| (s * gain).clamp(-1.0, 1.0)).collect();
            (detector.predict_f32(&clamped) >= VAD_THRESHOLD).then_some(index)
        })
        .collect()
}

fn rms(samples: &[f32]) -> f32 {
    (samples.iter().map(|s| s * s).sum::<f32>() / samples.len().max(1) as f32).sqrt()
}

pub fn voice_level(samples: &[f32]) -> f32 {
    let mut levels: Vec<f32> = samples.chunks_exact(VAD_FRAME).map(rms).collect();
    levels.sort_by(f32::total_cmp);
    levels.get(levels.len() * 9 / 10).copied().unwrap_or(0.0)
}

pub struct Speech {
    pub samples: Vec<f32>,
    pub voiced: usize,
}

pub fn loud_speech(samples: &[f32]) -> Speech {
    let frames: Vec<&[f32]> = samples.chunks_exact(VAD_FRAME).collect();
    let least = voice_level(samples) * NEAR_VOICE;
    let loud: Vec<usize> = voiced_frames(samples)
        .into_iter()
        .filter(|index| rms(frames[*index]) >= least)
        .collect();
    let mut kept = Vec::new();
    let mut next = loud.first().copied().unwrap_or(0);
    for index in &loud {
        let from = next.max(index.saturating_sub(LONGEST_GAP_FRAMES));
        kept.extend(frames[from..=*index].iter().flat_map(|frame| frame.iter()));
        next = index + 1;
    }
    Speech {
        samples: kept,
        voiced: loud.len() * VAD_FRAME,
    }
}

pub fn has_speech_as_loud_as(samples: &[f32], voice: f32) -> bool {
    let frames: Vec<&[f32]> = samples.chunks_exact(VAD_FRAME).collect();
    let spoken = voiced_frames(samples)
        .into_iter()
        .filter(|index| rms(frames[*index]) >= voice * SAME_VOICE)
        .count();
    spoken > VAD_PADDING_FRAMES
}

pub fn quiet_ms(samples: &[f32]) -> usize {
    let spoken = voiced_frames(samples)
        .last()
        .map_or(0, |last| (last + 1) * VAD_FRAME);
    (samples.len() - spoken) * 1_000 / SAMPLE_RATE as usize
}

pub fn trim_to_speech(samples: &[f32]) -> &[f32] {
    let voiced = voiced_frames(samples);
    let (Some(first), Some(last)) = (voiced.first(), voiced.last()) else {
        return &[];
    };
    let start = first.saturating_sub(VAD_PADDING_FRAMES) * VAD_FRAME;
    let end = ((last + 1 + VAD_PADDING_FRAMES) * VAD_FRAME).min(samples.len());
    &samples[start..end]
}

pub fn read_wav_16k_mono(path: &str) -> Result<Vec<f32>, String> {
    let mut reader =
        hound::WavReader::open(path).map_err(|e| format!("Cannot read {path}: {e}"))?;
    let spec = reader.spec();
    let interleaved: Vec<f32> = match spec.sample_format {
        hound::SampleFormat::Float => reader.samples::<f32>().collect::<Result<_, _>>(),
        hound::SampleFormat::Int => {
            let scale = (1_i64 << (spec.bits_per_sample - 1)) as f32;
            reader
                .samples::<i32>()
                .map(|s| s.map(|v| v as f32 / scale))
                .collect::<Result<_, _>>()
        }
    }
    .map_err(|e| format!("Cannot decode {path}: {e}"))?;
    let channels = spec.channels.max(1) as usize;
    let mono: Vec<f32> = interleaved
        .chunks(channels)
        .map(|frame| frame.iter().sum::<f32>() / frame.len() as f32)
        .collect();
    Ok(resample_linear(&mono, spec.sample_rate, SAMPLE_RATE))
}

fn resample_linear(samples: &[f32], from: u32, to: u32) -> Vec<f32> {
    if from == to || samples.is_empty() {
        return samples.to_vec();
    }
    let ratio = from as f64 / to as f64;
    let length = (samples.len() as f64 / ratio).floor() as usize;
    (0..length)
        .map(|index| {
            let position = index as f64 * ratio;
            let base = position.floor() as usize;
            let next = (base + 1).min(samples.len() - 1);
            let fraction = (position - base as f64) as f32;
            samples[base] * (1.0 - fraction) + samples[next] * fraction
        })
        .collect()
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn silence_has_no_speech() {
        assert!(trim_to_speech(&vec![0.0; 16_000]).is_empty());
    }

    #[test]
    fn silence_is_quiet_for_its_whole_length() {
        assert_eq!(quiet_ms(&vec![0.0; 16_000]), 1_000);
        assert!(!has_speech_as_loud_as(&vec![0.0; 16_000], 0.0));
    }

    #[test]
    fn the_voice_level_follows_the_loud_word_and_not_the_quiet_room() {
        let mut clip = sine(300.0, 0.005).repeat(75);
        clip.extend(sine(300.0, 0.05).repeat(20));
        assert!((voice_level(&clip) - 0.05 / 2f32.sqrt()).abs() < 0.002);
        assert_eq!(voice_level(&[]), 0.0);
    }

    #[test]
    fn quiet_and_loud_voices_reach_the_same_level_and_silence_stays_low() {
        let settled = |amplitude: f32| {
            let mut leveller = Leveller::new();
            let tone = sine(300.0, amplitude);
            (0..10).fold(0.0, |_, _| peak_of(&leveller.level(&tone)))
        };
        assert!((settled(0.03) - VOICE_PEAK).abs() < 0.01);
        assert!((settled(0.8) - VOICE_PEAK).abs() < 0.01);
        assert!(settled(0.0005) < 0.01);
    }

    #[test]
    fn a_sudden_loud_word_is_never_distorted_for_long() {
        let mut leveller = Leveller::new();
        leveller.level(&sine(300.0, 0.01));
        let word = sine(300.0, 0.9);
        let peaks: Vec<f32> = (0..4).map(|_| peak_of(&leveller.level(&word))).collect();
        assert!(peaks.iter().all(|peak| *peak <= 1.0));
        assert!(peaks[3] <= VOICE_PEAK + 0.001);
    }

    #[test]
    fn a_key_press_does_not_turn_a_quiet_voice_down() {
        let voice = sine(300.0, 0.03);
        let mut press = voice.clone();
        press[100..200].fill(0.8);
        let mut leveller = Leveller::new();
        (0..5).for_each(|_| drop(leveller.level(&voice)));
        leveller.level(&press);
        assert!((peak_of(&leveller.level(&voice)) - VOICE_PEAK).abs() < 0.01);
        let clip = [voice.repeat(5), press, voice.repeat(5)].concat();
        assert!((peak_of(&louder(&clip)[..BAND_WINDOW]) - VOICE_PEAK).abs() < 0.01);
    }

    fn sine(freq: f32, amplitude: f32) -> Vec<f32> {
        (0..BAND_WINDOW)
            .map(|n| amplitude * (2.0 * std::f32::consts::PI * freq * n as f32 / 16_000.0).sin())
            .collect()
    }

    #[test]
    fn bands_are_quiet_for_silence() {
        let bands = frequency_bands(&vec![0.0; BAND_WINDOW], BAND_COUNT);
        assert_eq!(bands.len(), BAND_COUNT);
        assert!(bands.iter().all(|value| *value == 0.0));
    }

    #[test]
    fn a_tone_lights_the_band_it_falls_in() {
        let low = frequency_bands(&sine(200.0, 0.5), BAND_COUNT);
        let high = frequency_bands(&sine(3_000.0, 0.5), BAND_COUNT);
        let peak = |bands: &[f32]| {
            bands.iter().enumerate().fold(
                0,
                |best, (index, value)| if *value > bands[best] { index } else { best },
            )
        };
        assert!(peak(&low) < BAND_COUNT / 3, "200 Hz peaks low: {:?}", low);
        assert!(
            peak(&high) > BAND_COUNT * 2 / 3,
            "3 kHz peaks high: {:?}",
            high
        );
        assert!(low
            .iter()
            .chain(high.iter())
            .all(|value| (0.0..=1.0).contains(value)));
    }

    #[test]
    fn precomputed_tables_match_tables_built_for_the_call() {
        let tone = sine(440.0, 0.3);
        assert_eq!(
            frequency_bands(&tone, BAND_COUNT),
            Spectrum::new(BAND_WINDOW, BAND_COUNT).measure(&tone)
        );
        assert_eq!(frequency_bands(&tone[..100], BAND_COUNT).len(), BAND_COUNT);
    }

    #[test]
    fn a_louder_voice_draws_taller_bars() {
        let quiet = frequency_bands(&sine(500.0, 0.02), BAND_COUNT);
        let loud = frequency_bands(&sine(500.0, 0.5), BAND_COUNT);
        let max = |bands: &[f32]| bands.iter().cloned().fold(0.0, f32::max);
        assert!(max(&loud) > max(&quiet));
    }

    #[test]
    fn a_recording_stops_growing_at_its_limit() {
        let mut samples = Vec::new();
        record(&mut samples, &[0.1; 6], 10);
        record(&mut samples, &[0.2; 6], 10);
        record(&mut samples, &[0.3; 6], 10);
        assert_eq!(samples.len(), 10);
        assert_eq!(samples[9], 0.2);
    }

    #[test]
    fn resampling_halves_the_length_from_32k() {
        assert_eq!(
            resample_linear(&vec![0.5; 3_200], 32_000, 16_000).len(),
            1_600
        );
    }
}
