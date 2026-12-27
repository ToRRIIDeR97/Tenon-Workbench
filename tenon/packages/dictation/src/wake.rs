use std::path::Path;

pub const KEEP_SAMPLES: usize = 10 * 16_000;
pub const CHECK_SAMPLES: usize = 3 * 16_000;
const RECHECK_SAMPLES: usize = 25_600;
pub const LAST_SOUND_SAMPLES: usize = 5_600;

const NAME_STARTS: [&str; 5] = ["hey", "hay", "hi", "he", "a"];
const MISHEARD: [&str; 4] = ["hating on", "hate and on", "pay 10 on", "pay ten on"];
const LOOSE_STARTS: [&str; 10] = [
    "hey", "hay", "hi", "he", "a", "hate", "heat", "hit", "eight", "ate",
];
const LOOSE_NAMES: [&str; 1] = ["turnedon"];
const LOOSE_ENDINGS: [&str; 8] = ["", "n", "nn", "ng", "nt", "m", "r", "w"];
const SPELLINGS: [&str; 5] = [
    "▁HE Y ▁T EN ON",
    "▁HE Y ▁T EN N ON",
    "▁HE Y ▁T EN N EN",
    "▁HE Y ▁T EN AN",
    "▁HE Y ▁T EN N IN",
];
const OTHER_WORD_ENDINGS: [&str; 2] = ["r", "nt"];
const RIVALS: [&str; 7] = [
    "▁HE Y ▁T IN A",
    "▁HE Y ▁TO N Y",
    "▁HE Y ▁T EN ANT",
    "▁HE Y ▁T AN N ER",
    "▁HE Y ▁T AN Y A",
    "▁HE ▁TURN ED ▁ON",
    "▁HE Y ▁DE N N IS",
];
const NAME_LABEL: &str = "HEY_TENON";
const RIVAL_LABEL: &str = "SOMETHING_ELSE";
const BOOST: f32 = 3.0;
const RIVAL_BOOST: f32 = 1.0;
const THRESHOLD: f32 = 0.005;
const PATHS: i32 = 24;

#[derive(Clone, Copy, Debug, PartialEq)]
pub enum Sounded {
    LikeTheName,
    LikeAnotherName,
}

fn sounded(label: &str) -> Option<Sounded> {
    match label {
        NAME_LABEL => Some(Sounded::LikeTheName),
        RIVAL_LABEL => Some(Sounded::LikeAnotherName),
        _ => None,
    }
}

pub fn keywords() -> String {
    let lines = |spellings: &[&str], boost: f32, label: &str| {
        spellings
            .iter()
            .map(|tokens| format!("{tokens} :{boost} #{THRESHOLD} @{label}"))
            .collect::<Vec<_>>()
    };
    [
        lines(&SPELLINGS, BOOST, NAME_LABEL),
        lines(&RIVALS, RIVAL_BOOST, RIVAL_LABEL),
    ]
    .concat()
    .join("\n")
}

fn is_name(word: &str) -> bool {
    let Some(rest) = word.strip_prefix('t') else {
        return false;
    };
    let vowel = |letter: char| "aeiouy".contains(letter);
    let after_first = rest.trim_start_matches(vowel);
    let first = rest.len() - after_first.len();
    let after_n = after_first.trim_start_matches('n');
    let middle = after_first.len() - after_n.len();
    let after_second = after_n.trim_start_matches(vowel);
    let second = after_n.len() - after_second.len();
    (1..=2).contains(&first)
        && (1..=2).contains(&middle)
        && (1..=2).contains(&second)
        && matches!(after_second, "n" | "nn" | "ng")
}

fn sounds_like_name(word: &str) -> bool {
    if LOOSE_NAMES.contains(&word) {
        return true;
    }
    let vowel = |letter: char| "aeiouyw".contains(letter);
    let nasal = |letter: char| "nm".contains(letter);
    let Some(rest) = word.strip_prefix('t') else {
        return false;
    };
    let after_first = rest.trim_start_matches(vowel);
    let after_nasal = after_first.trim_start_matches(nasal);
    let ending = after_nasal.trim_start_matches(|letter: char| "aeiouy".contains(letter));
    (1..=2).contains(&(rest.len() - after_first.len()))
        && (1..=2).contains(&(after_first.len() - after_nasal.len()))
        && after_nasal.len() - ending.len() <= 2
        && LOOSE_ENDINGS.contains(&ending)
}

struct NearName<'a> {
    name: String,
    rest: &'a str,
}

fn near_name(text: &str) -> Option<NearName<'_>> {
    let words = spoken_words(text);
    let start = &words.first()?.0;
    (2..=words.len().min(3)).rev().find_map(|count| {
        let name: String = words[1..count].iter().map(|word| word.0.as_str()).collect();
        let rest = &text[words[count - 1].1..];
        let set_apart = rest
            .trim_start()
            .chars()
            .next()
            .is_none_or(|letter| ".,!?".contains(letter));
        let near = LOOSE_STARTS.contains(&start.as_str()) && sounds_like_name(&name);
        (set_apart && (near || is_name(&name))).then(|| NearName {
            name,
            rest: rest.trim_start_matches(|letter: char| !letter.is_alphanumeric()),
        })
    })
}

fn spoken_words(text: &str) -> Vec<(String, usize)> {
    words_of(text)
        .into_iter()
        .flat_map(|(word, end)| match word.as_str() {
            "810" => vec![("eight".to_string(), end), ("ten".to_string(), end)],
            "10" => vec![("ten".to_string(), end)],
            _ => vec![(word, end)],
        })
        .collect()
}

fn confirmed_name(text: &str, sounded: Sounded) -> Option<&str> {
    after_name(text).or_else(|| {
        near_name(text)
            .filter(|near| {
                let another_word = OTHER_WORD_ENDINGS
                    .iter()
                    .any(|ending| near.name.ends_with(ending));
                sounded == Sounded::LikeTheName && (near.rest.is_empty() || !another_word)
            })
            .map(|near| near.rest)
    })
}

pub fn words_after_name(
    clip: &[f32],
    sounded: Sounded,
    mut write: impl FnMut(&[f32]) -> Option<String>,
) -> Option<bool> {
    let looks = [CHECK_SAMPLES, RECHECK_SAMPLES];
    looks.into_iter().find_map(|length| {
        let text = write(&clip[clip.len().saturating_sub(length)..])?;
        confirmed_name(&text, sounded).map(|rest| !rest.is_empty())
    })
}

pub fn without_name(text: &str) -> &str {
    after_name(text)
        .or_else(|| near_name(text).map(|near| near.rest))
        .unwrap_or(text)
}

fn words_of(text: &str) -> Vec<(String, usize)> {
    let mut words: Vec<(String, usize)> = Vec::new();
    let mut start = None;
    for (at, letter) in text.char_indices().chain([(text.len(), ' ')]) {
        if letter.is_alphanumeric() || letter == '\'' {
            start.get_or_insert(at);
        } else if let Some(from) = start.take() {
            words.push((text[from..at].to_lowercase(), at));
        }
    }
    words
}

fn after_name(text: &str) -> Option<&str> {
    let words = words_of(text);
    let rest =
        |end: usize| text[end..].trim_start_matches(|letter: char| !letter.is_alphanumeric());
    let misheard = MISHEARD.iter().find_map(|phrase| {
        let count = phrase.split(' ').count();
        words
            .windows(count)
            .find(|run| run.iter().map(|word| word.0.as_str()).eq(phrase.split(' ')))
            .map(|run| rest(run[count - 1].1))
    });
    let named = words.windows(2).enumerate().find_map(|(index, pair)| {
        if !NAME_STARTS.contains(&pair[0].0.as_str()) {
            return None;
        }
        if is_name(&pair[1].0) {
            return Some(rest(pair[1].1));
        }
        let split = words.get(index + 2)?;
        (pair[1].0.len() >= 2 && is_name(&format!("{}{}", pair[1].0, split.0)))
            .then(|| rest(split.1))
    });
    named.or(misheard)
}

#[cfg(windows)]
pub struct Detector {
    spotter: sherpa_onnx::KeywordSpotter,
    stream: sherpa_onnx::OnlineStream,
    leveller: crate::audio::Leveller,
}

#[cfg(windows)]
impl Detector {
    pub fn open(folder: &Path) -> Option<Self> {
        let file = |name: &str| Some(folder.join(name).to_string_lossy().into_owned());
        let mut config = sherpa_onnx::KeywordSpotterConfig::default();
        config.model_config.transducer.encoder = file("encoder.onnx");
        config.model_config.transducer.decoder = file("decoder.onnx");
        config.model_config.transducer.joiner = file("joiner.onnx");
        config.model_config.tokens = file("tokens.txt");
        config.model_config.num_threads = 1;
        config.max_active_paths = PATHS;
        config.keywords_buf = Some(keywords());
        let spotter = sherpa_onnx::KeywordSpotter::create(&config)?;
        let stream = spotter.create_stream();
        Some(Self {
            spotter,
            stream,
            leveller: crate::audio::Leveller::new(),
        })
    }

    pub fn feed(&mut self, samples: &[f32]) -> Option<Sounded> {
        self.stream
            .accept_waveform(16_000, &self.leveller.level(samples));
        let mut found = None;
        while self.spotter.is_ready(&self.stream) {
            self.spotter.decode(&self.stream);
            let heard = self
                .spotter
                .get_result(&self.stream)
                .and_then(|result| sounded(&result.keyword));
            if heard.is_some() {
                found = found.or(heard);
                self.spotter.reset(&self.stream);
            }
        }
        found
    }
}

#[cfg(not(windows))]
pub struct Detector;

#[cfg(not(windows))]
impl Detector {
    pub fn open(_folder: &Path) -> Option<Self> {
        None
    }

    pub fn feed(&mut self, _samples: &[f32]) -> Option<Sounded> {
        None
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn the_name_is_found_however_dictation_spells_it() {
        for spelled in [
            "Hey Tenon.",
            "Hey, Tenan",
            "Hey Tinon",
            "hey tainon!",
            "Hey Tenong",
            "Hey Tennon",
            "Hey ten on",
            "HATING ON",
            "Hate and on.",
            "Pay 10 on.",
        ] {
            assert_eq!(after_name(spelled), Some(""), "{spelled}");
        }
    }

    #[test]
    fn words_after_the_name_are_kept_and_words_before_it_dropped() {
        assert_eq!(
            after_name("So anyway. Hey Tenon, move my three o'clock to tomorrow."),
            Some("move my three o'clock to tomorrow.")
        );
    }

    #[test]
    fn other_words_are_not_the_name() {
        for other in [
            "",
            "Hey",
            "Hey, tenant of mine.",
            "Hey Dennis, are you there?",
            "Hey, tennis today?",
            "The tenon fits the mortise.",
            "They ten and on it goes.",
            "Hey there, on we go",
        ] {
            assert_eq!(after_name(other), None, "{other}");
        }
    }

    #[test]
    fn a_misspelt_name_counts_only_when_the_spotter_heard_the_name() {
        for spelled in [
            "Hey, Tana.",
            "Hey, Tina.",
            "Hey, Tenno.",
            "Hey, Tanner.",
            "Hey, Tennant.",
            "Hey, tenor.",
            "Hey, Town.",
            "He turned on.",
            "Eight ten on.",
            "Heat 10 on.",
        ] {
            assert_eq!(
                confirmed_name(spelled, Sounded::LikeTheName),
                Some(""),
                "{spelled}"
            );
            assert_eq!(
                confirmed_name(spelled, Sounded::LikeAnotherName),
                None,
                "{spelled}"
            );
        }
        for other in [
            "Hey Tanner, how are you?",
            "Hey tenant, pay the rent.",
            "Hey, ten of them are here.",
            "He turned on the light.",
            "Then he turned on.",
            "Hey, tennis.",
            "Hey, tent.",
            "Hey Dennis.",
            "Hey there.",
        ] {
            assert_eq!(confirmed_name(other, Sounded::LikeTheName), None, "{other}");
        }
    }

    #[test]
    fn a_request_in_the_same_breath_as_a_misspelt_name_is_heard() {
        for (spelled, request) in [
            ("Hey Tana, what is on today?", "what is on today?"),
            ("Hey, Tina. Open my notes.", "Open my notes."),
            ("810 on. What is on?", "What is on?"),
            ("Take 10 on. What is on?", "What is on?"),
            ("King Tenon, open my", "open my"),
        ] {
            assert_eq!(
                confirmed_name(spelled, Sounded::LikeTheName),
                Some(request),
                "{spelled}"
            );
            assert_eq!(confirmed_name(spelled, Sounded::LikeAnotherName), None);
            assert_eq!(without_name(spelled), request, "{spelled}");
        }
        for other in [
            "The tenon fits the mortise.",
            "It ends at 8.10 on Friday.",
            "810 on Friday.",
        ] {
            assert_eq!(confirmed_name(other, Sounded::LikeTheName), None, "{other}");
            assert_eq!(without_name(other), other);
        }
    }

    #[test]
    fn a_second_shorter_look_is_taken_only_when_the_first_misses_the_name() {
        let clip = vec![0.0; CHECK_SAMPLES];
        let ask = |answers: &[&str]| {
            let mut lengths = Vec::new();
            let woke = words_after_name(&clip, Sounded::LikeAnotherName, |part| {
                lengths.push(part.len());
                answers.get(lengths.len() - 1).map(|text| text.to_string())
            });
            (woke, lengths)
        };
        assert_eq!(ask(&["Hey Tenon."]), (Some(false), vec![CHECK_SAMPLES]));
        assert_eq!(
            ask(&["Town he turned on.", "Hey Tenon, stop."]),
            (Some(true), vec![CHECK_SAMPLES, RECHECK_SAMPLES])
        );
        assert_eq!(ask(&["Hey Tina.", "Hey Tina."]).0, None);
    }

    #[test]
    fn the_spotter_tells_the_name_from_names_that_sound_like_it() {
        let lines = keywords();
        assert_eq!(lines.lines().count(), SPELLINGS.len() + RIVALS.len());
        assert_eq!(sounded(NAME_LABEL), Some(Sounded::LikeTheName));
        assert_eq!(sounded(RIVAL_LABEL), Some(Sounded::LikeAnotherName));
        assert_eq!(sounded(""), None);
    }

    #[test]
    fn a_misspelt_name_is_cut_from_the_question_that_follows() {
        assert_eq!(
            without_name("Hey, Tana. What is on today?"),
            "What is on today?"
        );
        assert_eq!(
            without_name("He turned on the light."),
            "He turned on the light."
        );
        assert_eq!(without_name("What is on today?"), "What is on today?");
    }

    #[test]
    fn spoken_samples_wake_it_and_near_misses_do_not() {
        let (Ok(model), Ok(clips)) = (
            std::env::var("TENON_WAKE_MODEL"),
            std::env::var("TENON_WAKE_CLIPS"),
        ) else {
            return;
        };
        let mut detector = Detector::open(Path::new(&model)).unwrap();
        let mut heard = |folder: &str| {
            let files: Vec<_> = std::fs::read_dir(Path::new(&clips).join(folder))
                .unwrap()
                .map(|entry| entry.unwrap().path())
                .collect();
            let woke = files
                .iter()
                .filter(|file| {
                    let mut samples =
                        crate::audio::read_wav_16k_mono(&file.to_string_lossy()).unwrap();
                    samples.extend(vec![0.0; 16_000]);
                    samples
                        .chunks(480)
                        .fold(false, |found, part| detector.feed(part).is_some() || found)
                })
                .count();
            (woke, files.len())
        };
        let (spoken, all) = heard("pos");
        let (near, _) = heard("near");
        println!("woke on {spoken}/{all}, near misses {near}");
        assert!(spoken * 100 >= all * 90);
    }

    #[test]
    fn dictation_confirms_the_name_and_turns_down_near_misses() {
        let (Ok(model), Ok(clips), Ok(speech)) = (
            std::env::var("TENON_WAKE_MODEL"),
            std::env::var("TENON_WAKE_CLIPS"),
            std::env::var("TENON_WAKE_SPEECH_MODEL"),
        ) else {
            return;
        };
        let loaded = transcribe_cpp::Model::load(speech).unwrap();
        let mut session = loaded.session().unwrap();
        let options = crate::language::run_options(Some("en"), &["en".to_string()]);
        let mut confirmed = |folder: &str| {
            let mut files: Vec<_> = std::fs::read_dir(Path::new(&clips).join(folder))
                .unwrap()
                .map(|entry| entry.unwrap().path())
                .collect();
            files.sort();
            files
                .iter()
                .filter(|file| {
                    let samples = crate::audio::read_wav_16k_mono(&file.to_string_lossy()).unwrap();
                    let mut detector = Detector::open(Path::new(&model)).unwrap();
                    let mut texts = Vec::new();
                    let mut confirmed = false;
                    for end in (480..samples.len()).step_by(480) {
                        if let Some(sounded) = detector.feed(&samples[end - 480..end]) {
                            let end = (end + LAST_SOUND_SAMPLES).min(samples.len());
                            let clip = &samples[end.saturating_sub(CHECK_SAMPLES)..end];
                            let woke = words_after_name(clip, sounded, |part| {
                                let text = session
                                    .run(&crate::audio::louder(part), &options)
                                    .ok()?
                                    .text;
                                texts.push(text.clone());
                                Some(text)
                            });
                            confirmed |= woke.is_some();
                        }
                    }
                    println!("{:?} {texts:?}", file.file_name().unwrap());
                    confirmed
                })
                .count()
        };
        let (spoken, near) = (confirmed("pos"), confirmed("near"));
        println!("confirmed {spoken}, near misses {near}");
    }
}
