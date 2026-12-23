use std::fs::{File, OpenOptions};
use std::future::Future;
use std::io::{self, Write};
use std::path::Path;
use std::process::{ExitStatus, Stdio};
use std::time::Duration;

use tenon_engine::truncate::shell_tail;
use tokio::io::{AsyncRead, AsyncReadExt};
use tokio::process::{Child, Command};
use tokio::time::{interval_at, sleep_until, Instant};

use super::{is_powershell, is_server_credential, name};
use crate::ids;

const SHOWN_UNITS: usize = 30_000;
const PROGRESS_EVERY: Duration = Duration::from_millis(250);
const EXTRA_WAIT: Duration = Duration::from_millis(100);
const FORCE_AFTER: Duration = Duration::from_secs(3);
const OUTPUT_GRACE: Duration = Duration::from_millis(500);
const READ_BYTES: usize = 64 * 1024;

pub struct Job<'a> {
    pub shell: &'a str,
    pub command: &'a str,
    pub cwd: &'a str,
    pub env: Vec<(String, String)>,
    pub timeout: Duration,
    pub folder: &'a Path,
    pub max_lines: f64,
    pub max_bytes: f64,
}

pub struct Finished {
    pub output: String,
    pub shown: String,
    pub code: Option<i32>,
    pub file: Option<String>,
    pub cut: bool,
    pub expired: bool,
    pub stopped: bool,
}

#[derive(Default)]
struct Decoder {
    waiting: Vec<u8>,
    started: bool,
}

impl Decoder {
    fn decode(&mut self, bytes: &[u8]) -> String {
        self.waiting.extend_from_slice(bytes);
        let mut complete = self.waiting.len();
        let held = if bytes.is_empty() { 0 } else { 3 };
        for size in 1..=held.min(complete) {
            let at = self.waiting.len() - size;
            let needed = match self.waiting[at] {
                0xc2..=0xdf => 2,
                0xe0..=0xef => 3,
                0xf0..=0xf4 => 4,
                0x80..=0xbf => continue,
                _ => break,
            };
            let tail = &self.waiting[at..];
            let valid = std::str::from_utf8(tail).is_err_and(|error| error.error_len().is_none());
            if size < needed && valid {
                complete = at;
            }
            break;
        }
        let ready: Vec<u8> = self.waiting.drain(..complete).collect();
        let text = String::from_utf8_lossy(&ready).into_owned();
        if self.started || text.is_empty() {
            return text;
        }
        self.started = true;
        text.strip_prefix('\u{feff}')
            .map_or(text.clone(), str::to_owned)
    }
}

fn last_units(text: &str, limit: usize) -> Option<&str> {
    if text.len() <= limit {
        return None;
    }
    let mut units = 0;
    for (at, letter) in text.char_indices().rev() {
        units += letter.len_utf16();
        if units > limit {
            return Some(&text[at + letter.len_utf8()..]);
        }
    }
    None
}

fn preview(text: &str) -> String {
    last_units(text, SHOWN_UNITS).map_or_else(|| text.to_owned(), |end| format!("...\n\n{end}"))
}

struct Output<'a> {
    job: &'a Job<'a>,
    recent: String,
    whole: bool,
    file: Option<(String, File)>,
}

impl Output<'_> {
    fn save(&mut self) -> io::Result<()> {
        std::fs::create_dir_all(self.job.folder)?;
        let path = self.job.folder.join(ids::ascending("tool"));
        let mut file = OpenOptions::new().append(true).create(true).open(&path)?;
        file.write_all(self.recent.as_bytes())?;
        self.file = Some((path.to_string_lossy().into_owned(), file));
        Ok(())
    }

    fn add(&mut self, text: &str) -> io::Result<()> {
        self.recent.push_str(text);
        match &mut self.file {
            Some((_, file)) => file.write_all(text.as_bytes())?,
            None if self.recent.len() as f64 > self.job.max_bytes => self.save()?,
            None => {}
        }
        let keep = (self.job.max_bytes as usize * 2).max(SHOWN_UNITS * 4);
        if self.recent.len() > keep * 2 {
            let start = self.recent.ceil_char_boundary(self.recent.len() - keep);
            self.recent.drain(..start);
            self.whole = false;
        }
        Ok(())
    }

    fn shown(&self) -> String {
        preview(&self.recent)
    }
}

pub(super) fn hide_window(command: &mut std::process::Command) {
    #[cfg(windows)]
    {
        use std::os::windows::process::CommandExt;
        const CREATE_NO_WINDOW: u32 = 0x0800_0000;
        command.creation_flags(CREATE_NO_WINDOW);
    }
    #[cfg(not(windows))]
    let _ = command;
}

fn command(job: &Job) -> Command {
    let mut command = std::process::Command::new(job.shell);
    let shell = name(job.shell);
    if cfg!(windows) && is_powershell(&shell) {
        command.args(["-NoLogo", "-NoProfile", "-NonInteractive", "-Command"]);
        command.arg(job.command);
    } else {
        #[cfg(windows)]
        if shell == "cmd" {
            use std::os::windows::process::CommandExt;
            command.args(["/d", "/s", "/c"]);
            command.raw_arg(format!("\"{}\"", job.command));
        } else {
            command.args(["-c", job.command]);
        }
        #[cfg(not(windows))]
        command.args(["-c", job.command]);
    }
    hide_window(&mut command);
    let env = job
        .env
        .iter()
        .filter(|(name, _)| !is_server_credential(name));
    command
        .env_clear()
        .envs(env.map(|(name, value)| (name, value)));
    command.current_dir(job.cwd);
    command.stdin(Stdio::null());
    command.stdout(Stdio::piped()).stderr(Stdio::piped());
    #[cfg(unix)]
    {
        use std::os::unix::process::CommandExt;
        command.process_group(0);
    }
    let mut command = Command::from(command);
    command.kill_on_drop(true);
    command
}

struct Group {
    id: Option<u32>,
}

impl Group {
    #[cfg(unix)]
    fn signal(&self, force: bool) {
        let Some(id) = self.id.and_then(|id| i32::try_from(id).ok()) else {
            return;
        };
        let signal = if force { libc::SIGKILL } else { libc::SIGTERM };
        unsafe {
            libc::kill(-id, signal);
        }
    }

    #[cfg(windows)]
    fn signal(&self, _force: bool) {
        let Some(id) = self.id else {
            return;
        };
        let mut command = std::process::Command::new("taskkill");
        command.args(["/pid", &id.to_string(), "/T", "/F"]);
        command.stdout(Stdio::null()).stderr(Stdio::null());
        hide_window(&mut command);
        let _ = command.status();
    }
}

impl Drop for Group {
    fn drop(&mut self) {
        self.signal(true);
    }
}

async fn read(pipe: &mut Option<impl AsyncRead + Unpin>, buffer: &mut [u8]) -> usize {
    let Some(source) = pipe else {
        return std::future::pending().await;
    };
    let size = source.read(buffer).await.unwrap_or_default();
    if size == 0 {
        *pipe = None;
    }
    size
}

fn code(status: ExitStatus) -> io::Result<i32> {
    #[cfg(unix)]
    if let Some(signal) = std::os::unix::process::ExitStatusExt::signal(&status) {
        return Err(io::Error::other(format!(
            "Process interrupted due to receipt of signal: '{}'",
            signal_name(signal)
        )));
    }
    Ok(status.code().unwrap_or_default())
}

#[cfg(unix)]
fn signal_name(signal: i32) -> String {
    let name = match signal {
        libc::SIGABRT => "SIGABRT",
        libc::SIGBUS => "SIGBUS",
        libc::SIGFPE => "SIGFPE",
        libc::SIGHUP => "SIGHUP",
        libc::SIGILL => "SIGILL",
        libc::SIGINT => "SIGINT",
        libc::SIGKILL => "SIGKILL",
        libc::SIGPIPE => "SIGPIPE",
        libc::SIGQUIT => "SIGQUIT",
        libc::SIGSEGV => "SIGSEGV",
        libc::SIGTERM => "SIGTERM",
        other => return other.to_string(),
    };
    name.into()
}

fn start(job: &Job) -> io::Result<(Child, Group)> {
    let folder = Path::new(job.cwd);
    if !folder.exists() {
        let missing = format!("NotFound: FileSystem.access ({})", job.cwd);
        return Err(io::Error::other(missing));
    }
    if !folder.is_dir() {
        let wrong = format!("ENOTDIR: not a directory, posix_spawn '{}'", job.shell);
        return Err(io::Error::other(wrong));
    }
    let child = command(job).spawn()?;
    let group = Group { id: child.id() };
    Ok((child, group))
}

pub async fn run<P: Future<Output = ()>>(
    job: &Job<'_>,
    stop: impl Future<Output = ()>,
    mut progress: impl FnMut(String) -> P,
) -> io::Result<Finished> {
    progress(String::new()).await;
    let (mut child, mut group) = start(job)?;
    let (mut stdout, mut stderr) = (child.stdout.take(), child.stderr.take());
    let (mut out, mut err) = (vec![0; READ_BYTES], vec![0; READ_BYTES]);
    let (mut out_text, mut err_text) = (Decoder::default(), Decoder::default());
    let mut output = Output {
        job,
        recent: String::new(),
        whole: true,
        file: None,
    };
    tokio::pin!(stop);
    let deadline = Instant::now() + job.timeout + EXTRA_WAIT;
    let mut ticks = interval_at(Instant::now() + PROGRESS_EVERY, PROGRESS_EVERY);
    let (mut expired, mut stopped) = (false, false);
    let mut force_at = None;
    let mut status = None;
    let mut give_up_at = None;
    let mut told: Option<Instant> = None;
    let mut is_new = false;
    while status.is_none() || stdout.is_some() || stderr.is_some() {
        let ending = expired || stopped || status.is_some();
        let text = tokio::select! {
            size = read(&mut stdout, &mut out) => out_text.decode(&out[..size]),
            size = read(&mut stderr, &mut err) => err_text.decode(&err[..size]),
            found = child.wait(), if status.is_none() => {
                status = Some(found?);
                give_up_at = Some(Instant::now() + OUTPUT_GRACE);
                continue;
            }
            () = async { sleep_until(give_up_at.unwrap_or(deadline)).await }, if give_up_at.is_some() => break,
            () = &mut stop, if !ending => {
                stopped = true;
                group.signal(false);
                force_at = Some(Instant::now() + FORCE_AFTER);
                continue;
            }
            () = sleep_until(deadline), if !ending => {
                expired = true;
                group.signal(false);
                force_at = Some(Instant::now() + FORCE_AFTER);
                continue;
            }
            () = async { sleep_until(force_at.unwrap_or(deadline)).await }, if force_at.is_some() => {
                group.signal(true);
                force_at = None;
                continue;
            }
            _ = ticks.tick() => String::new(),
        };
        if !text.is_empty() {
            output.add(&text)?;
            is_new = true;
        }
        if is_new && told.is_none_or(|told| told.elapsed() >= PROGRESS_EVERY) {
            is_new = false;
            told = Some(Instant::now());
            progress(output.shown()).await;
        }
    }
    if is_new {
        progress(output.shown()).await;
    }
    let status = status.map(code).transpose();
    if status.as_ref().is_ok_and(|code| *code != Some(0)) {
        group.signal(false);
    }
    group.id = None;
    let code = if expired || stopped { None } else { status? };

    let end = shell_tail(&output.recent, job.max_lines, job.max_bytes);
    if end.is_some() && output.file.is_none() {
        output.save()?;
    }
    let cut = end.is_some() || !output.whole;
    Ok(Finished {
        shown: output.shown(),
        output: end.unwrap_or(output.recent),
        code,
        file: output.file.map(|(path, _)| path),
        cut,
        expired,
        stopped,
    })
}
