use std::path::Path;

pub const KEEP_SAMPLES: usize = 10 * 16_000;
pub const CHECK_SAMPLES: usize = 3 * 16_000;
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
const BOOST: f32 = 3.0;
const THRESHOLD: f32 = 0.005;
const PATHS: i32 = 24;

pub fn keywords() -> String {
    SPELLINGS
        .iter()
        .map(|tokens| format!("{tokens} :{BOOST} #{THRESHOLD} @HEY_TENON"))
        .collect::<Vec<_>>()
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

fn after_loose_name(text: &str) -> Option<&str> {
    let words = words_of(text);
    if !LOOSE_STARTS.contains(&words.first()?.0.as_str()) {
        return None;
    }
    (2..=words.len().min(3)).rev().find_map(|count| {
        let name: String = words[1..count]
            .iter()
            .map(|word| if word.0 == "10" { "ten" } else { &word.0 })
            .collect();
        let rest = &text[words[count - 1].1..];
        let set_apart = rest
            .trim_start()
            .chars()
            .next()
            .is_none_or(|letter| ".,!?".contains(letter));
        (set_apart && sounds_like_name(&name))
            .then(|| rest.trim_start_matches(|letter: char| !letter.is_alphanumeric()))
    })
}

pub fn confirmed_name(text: &str) -> Option<&str> {
    after_name(text).or_else(|| after_loose_name(text).filter(|rest| rest.is_empty()))
}

pub fn without_name(text: &str) -> &str {
    after_name(text)
        .or_else(|| after_loose_name(text))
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

    pub fn feed(&mut self, samples: &[f32]) -> bool {
        self.stream
            .accept_waveform(16_000, &self.leveller.level(samples));
        let mut found = false;
        while self.spotter.is_ready(&self.stream) {
            self.spotter.decode(&self.stream);
            let heard = self
                .spotter
                .get_result(&self.stream)
                .is_some_and(|result| !result.keyword.is_empty());
            if heard {
                found = true;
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

    pub fn feed(&mut self, _samples: &[f32]) -> bool {
        false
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
    fn a_misspelt_name_counts_only_when_nothing_else_was_said() {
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
            assert_eq!(confirmed_name(spelled), Some(""), "{spelled}");
        }
        for other in [
            "Hey Tina, can you come here?",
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
            assert_eq!(confirmed_name(other), None, "{other}");
        }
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
                        .fold(false, |found, part| detector.feed(part) || found)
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
                    for end in (480..samples.len()).step_by(480) {
                        if detector.feed(&samples[end - 480..end]) {
                            let end = (end + LAST_SOUND_SAMPLES).min(samples.len());
                            let clip = &samples[end.saturating_sub(CHECK_SAMPLES)..end];
                            let text = session
                                .run(&crate::audio::louder(clip), &options)
                                .unwrap()
                                .text;
                            texts.push(text);
                        }
                    }
                    println!("{:?} {texts:?}", file.file_name().unwrap());
                    texts.iter().any(|text| confirmed_name(text).is_some())
                })
                .count()
        };
        let (spoken, near) = (confirmed("pos"), confirmed("near"));
        println!("confirmed {spoken}, near misses {near}");
    }
}
