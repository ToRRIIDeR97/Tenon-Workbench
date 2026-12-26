use std::path::Path;

const RATE: usize = 16_000;
const FRAME: usize = 256;
const NAME_SAMPLES: usize = RATE * 16 / 10;
pub const LISTEN_SAMPLES: usize = RATE * 12 / 10;
const WINDOW: usize = RATE * 15 / 10;
const HOP: usize = RATE / 2;
const LEAST_NAME: usize = RATE / 4;
const LEAST_SPEECH: usize = RATE * 4 / 10;
const SAME_PERSON: f32 = 0.30;
const SOMEONE_ELSE: f32 = 0.25;

pub struct Voices(Extractor);

pub struct Owner {
    voices: Voices,
    print: Vec<f32>,
}

fn likeness(left: &[f32], right: &[f32]) -> f32 {
    left.iter().zip(right).map(|(a, b)| a * b).sum()
}

pub fn unit(mut print: Vec<f32>) -> Vec<f32> {
    let length = print.iter().map(|v| v * v).sum::<f32>().sqrt();
    if length > 0.0 {
        print.iter_mut().for_each(|v| *v /= length);
    }
    print
}

impl Voices {
    pub fn open(model: &Path) -> Option<Self> {
        Extractor::open(model).map(Self)
    }

    pub fn print(&self, samples: &[f32], least: usize) -> Option<Vec<f32>> {
        let speech = crate::audio::loud_speech(samples);
        if speech.voiced < least {
            return None;
        }
        self.0
            .print(&crate::audio::louder(&speech.samples))
            .map(unit)
    }

    pub fn learn(&self, samples: &[f32]) -> Option<Vec<f32>> {
        self.print(samples, LEAST_NAME)
    }
}

impl Owner {
    pub fn new(voices: Voices, print: Vec<f32>) -> Self {
        Self {
            voices,
            print: unit(print),
        }
    }

    fn score(&self, samples: &[f32], least: usize) -> Option<f32> {
        self.voices
            .print(samples, least)
            .map(|print| likeness(&print, &self.print))
    }

    pub fn said_the_name(&self, clip: &[f32]) -> bool {
        let name = &clip[clip.len().saturating_sub(NAME_SAMPLES)..];
        self.score(name, LEAST_NAME)
            .is_some_and(|score| score >= SAME_PERSON)
    }

    pub fn is_someone_else(&self, samples: &[f32]) -> bool {
        let latest = &samples[samples.len().saturating_sub(LISTEN_SAMPLES)..];
        self.score(latest, LEAST_SPEECH)
            .is_some_and(|score| score < SOMEONE_ELSE)
    }

    pub fn own_part<'a>(&self, samples: &'a [f32]) -> &'a [f32] {
        if crate::audio::loud_speech(samples).voiced < LEAST_SPEECH {
            return samples;
        }
        let mine: Vec<usize> = (0..samples.len().saturating_sub(WINDOW - HOP).max(1))
            .step_by(HOP)
            .filter(|start| {
                let window = &samples[*start..(*start + WINDOW).min(samples.len())];
                self.score(window, LEAST_NAME)
                    .is_some_and(|score| score >= SAME_PERSON)
            })
            .collect();
        match (mine.first(), mine.last()) {
            (Some(first), Some(last)) => {
                &samples[first.saturating_sub(FRAME)..(last + WINDOW).min(samples.len())]
            }
            _ => &[],
        }
    }
}

#[cfg(windows)]
struct Extractor(sherpa_onnx::SpeakerEmbeddingExtractor);

#[cfg(windows)]
impl Extractor {
    fn open(model: &Path) -> Option<Self> {
        let config = sherpa_onnx::SpeakerEmbeddingExtractorConfig {
            model: Some(model.to_string_lossy().into_owned()),
            num_threads: 1,
            ..Default::default()
        };
        sherpa_onnx::SpeakerEmbeddingExtractor::create(&config).map(Self)
    }

    fn print(&self, samples: &[f32]) -> Option<Vec<f32>> {
        let stream = self.0.create_stream()?;
        stream.accept_waveform(RATE as i32, samples);
        stream.input_finished();
        self.0.compute(&stream)
    }
}

#[cfg(not(windows))]
struct Extractor;

#[cfg(not(windows))]
impl Extractor {
    fn open(_model: &Path) -> Option<Self> {
        None
    }

    fn print(&self, _samples: &[f32]) -> Option<Vec<f32>> {
        None
    }
}

#[cfg(all(test, windows))]
mod tests {
    use super::*;
    use crate::audio::{read_wav_16k_mono, voice_level};

    fn clips(folder: &Path, kind: &str) -> Vec<Vec<f32>> {
        let mut files: Vec<_> = std::fs::read_dir(folder)
            .unwrap()
            .map(|entry| entry.unwrap().path())
            .filter(|path| {
                path.file_name()
                    .unwrap()
                    .to_string_lossy()
                    .starts_with(kind)
            })
            .collect();
        files.sort();
        files
            .iter()
            .map(|path| read_wav_16k_mono(&path.to_string_lossy()).unwrap())
            .collect()
    }

    fn over(voice: &[f32], other: &[f32], loudness: f32) -> Vec<f32> {
        let gain = voice_level(voice) * loudness / voice_level(other);
        voice
            .iter()
            .zip(other.iter().cycle())
            .map(|(a, b)| a + b * gain)
            .collect()
    }

    #[test]
    fn tells_the_owner_from_other_people() {
        let (Ok(model), Ok(people)) = (
            std::env::var("TENON_VOICE_MODEL"),
            std::env::var("TENON_VOICE_PEOPLE"),
        ) else {
            return;
        };
        let folders: Vec<_> = std::fs::read_dir(people)
            .unwrap()
            .map(|entry| entry.unwrap().path())
            .collect();
        let count = folders.len();
        let mut owners = Vec::new();
        for folder in &folders {
            let voices = Voices::open(Path::new(&model)).unwrap();
            let taught: Vec<_> = clips(folder, "learn")
                .iter()
                .filter_map(|clip| voices.learn(clip))
                .collect();
            let sum = (0..taught[0].len())
                .map(|at| taught.iter().map(|print| print[at]).sum())
                .collect();
            owners.push(Owner::new(voices, sum));
        }
        let names: Vec<_> = folders.iter().map(|f| clips(f, "name")).collect();
        let talks: Vec<_> = folders.iter().map(|f| clips(f, "talk")).collect();
        let started = std::time::Instant::now();
        let rows: Vec<_> = std::thread::scope(|scope| {
            let runs: Vec<_> = owners
                .iter()
                .enumerate()
                .map(|(who, owner)| {
                    let (names, talks) = (&names, &talks);
                    scope.spawn(move || {
                        let other = |index: usize| (who + index + 1) % count;
                        let name = |clip: &[f32]| {
                            owner.score(&clip[clip.len() - NAME_SAMPLES..], LEAST_NAME)
                        };
                        let latest = |clip: &[f32]| {
                            owner.score(&clip[clip.len() - LISTEN_SAMPLES..], LEAST_SPEECH)
                        };
                        let named = |index: usize| {
                            let own = &names[who][index];
                            let video = over(own, &talks[other(index)][0], 0.35);
                            [name(own), name(&video), name(&names[other(index)][index])]
                        };
                        let talked = |index: usize| {
                            let own = &talks[who][index];
                            let video = &talks[other(index)][index];
                            let mixed = [own.as_slice(), video.as_slice()].concat();
                            let kept = owner.own_part(&mixed).len() as f32 / own.len() as f32;
                            (
                                [latest(own), latest(video)],
                                kept,
                                owner.own_part(video).is_empty(),
                            )
                        };
                        (
                            (0..names[who].len()).map(named).collect::<Vec<_>>(),
                            (0..talks[who].len()).map(talked).collect::<Vec<_>>(),
                        )
                    })
                })
                .collect();
            runs.into_iter().map(|run| run.join().unwrap()).collect()
        });
        let names: Vec<_> = rows.iter().flat_map(|row| &row.0).collect();
        let talks: Vec<_> = rows.iter().flat_map(|row| &row.1).collect();
        let above = |at: usize, limit: f32| {
            let hits = names
                .iter()
                .filter(|row| row[at].is_some_and(|score| score >= limit));
            hits.count() as f32 / names.len() as f32
        };
        let below = |at: usize, limit: f32| {
            let hits = talks
                .iter()
                .filter(|row| row.0[at].is_some_and(|score| score < limit));
            hits.count() as f32 / talks.len() as f32
        };
        for limit in [0.15, 0.2, 0.25, 0.3, 0.35, 0.4] {
            println!(
                "at {limit}: name own {:.3}, own over a video {:.3}, stranger {:.3}; turn own rejected {:.3}, other rejected {:.3}",
                above(0, limit),
                above(1, limit),
                above(2, limit),
                below(0, limit),
                below(1, limit)
            );
        }
        let kept = talks.iter().map(|row| row.1).sum::<f32>() / talks.len() as f32;
        let dropped = talks.iter().filter(|row| row.2).count() as f32 / talks.len() as f32;
        println!(
            "own part length {kept:.2}, someone else alone dropped {dropped:.2}, {:?}",
            started.elapsed()
        );
        assert!(above(0, SAME_PERSON) >= 0.9);
        assert!(above(2, SAME_PERSON) <= 0.08);
        assert!(below(0, SOMEONE_ELSE) <= 0.03);
    }
}
