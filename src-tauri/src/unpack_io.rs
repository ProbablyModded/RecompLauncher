//! Fork: unpacking that leaves the PC usable (Settings → Updates and downloads → Unpacking).
//!
//! Unpacking a release is a burst of small and large writes as fast as the drive takes them. On a
//! busy or slow drive that starves everything else of the disk, and the PC (the launcher's own
//! window included) stutters or freezes until it's done. Two things keep it in balance:
//!
//! - the thread doing the unpack runs as background work while it does (`background`): Windows'
//!   background mode lowers its disk, memory and processor priority, Linux gives its disk requests
//!   the lowest best-effort priority, and macOS throttles them. When nothing else wants the drive
//!   the unpack still runs at full speed.
//! - what is unpacked is kept to a byte rate (`PacedRead`), shared by every unpack running at once,
//!   so the write-back cache never fills faster than the drive empties it.
//!
//! "full" turns both off: the launcher's old behaviour.

use std::io::{self, Read};
use std::sync::atomic::{AtomicU8, Ordering};
use std::sync::Mutex;
use std::time::{Duration, Instant};

/// How hard unpacking leans on the drive.
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum Pace {
    /// As fast as it goes, at normal priority.
    Full,
    /// Background priority, up to BALANCED_RATE.
    Balanced,
    /// Background priority, up to GENTLE_RATE: for a hard drive, or playing while it unpacks.
    Gentle,
}

/// Bytes a second each pace allows across all unpacks. Balanced is well above what a hard drive
/// or a USB drive writes, so it only holds back a fast SSD from flooding its cache.
const BALANCED_RATE: u64 = 256 * 1024 * 1024;
const GENTLE_RATE: u64 = 64 * 1024 * 1024;

static PACE: AtomicU8 = AtomicU8::new(1);

impl Pace {
    /// The setting's stored name; anything unknown (or unset) is Balanced.
    pub fn from_name(name: &str) -> Pace {
        match name {
            "full" => Pace::Full,
            "gentle" => Pace::Gentle,
            _ => Pace::Balanced,
        }
    }

    fn rate(self) -> u64 {
        match self {
            Pace::Full => 0,
            Pace::Balanced => BALANCED_RATE,
            Pace::Gentle => GENTLE_RATE,
        }
    }

    fn code(self) -> u8 {
        match self {
            Pace::Full => 0,
            Pace::Balanced => 1,
            Pace::Gentle => 2,
        }
    }

    fn from_code(c: u8) -> Pace {
        match c {
            0 => Pace::Full,
            2 => Pace::Gentle,
            _ => Pace::Balanced,
        }
    }
}

pub fn set_pace(p: Pace) {
    PACE.store(p.code(), Ordering::Relaxed);
}

pub fn pace() -> Pace {
    Pace::from_code(PACE.load(Ordering::Relaxed))
}

// ---------- the byte rate ----------

/// One window of the shared rate: when it started and how much went through since. A fresh window
/// starts after a quiet moment, so a pause between two unpacks isn't paid back as a burst.
struct Window {
    since: Option<Instant>,
    bytes: u64,
}

static WINDOW: Mutex<Window> = Mutex::new(Window { since: None, bytes: 0 });
/// A window older than this starts over.
const WINDOW_SPAN: Duration = Duration::from_secs(2);
/// The longest single wait, so a cancelled install stops soon after.
const LONGEST_WAIT: Duration = Duration::from_millis(250);

/// How long to wait after `n` more bytes at `rate` bytes a second, counting everything every
/// unpack sent through this window.
fn wait_for(w: &mut Window, n: u64, rate: u64, now: Instant) -> Duration {
    let fresh = w.since.map(|s| now.duration_since(s) > WINDOW_SPAN).unwrap_or(true);
    if fresh {
        w.since = Some(now);
        w.bytes = 0;
    }
    w.bytes += n;
    let due = Duration::from_secs_f64(w.bytes as f64 / rate as f64);
    let gone = now.duration_since(w.since.unwrap_or(now));
    due.saturating_sub(gone)
}

/// Holds the calling thread until `n` more bytes fit the pace's rate.
fn take(n: usize) {
    let rate = pace().rate();
    if rate == 0 || n == 0 {
        return;
    }
    let wait = {
        let mut w = WINDOW.lock().unwrap_or_else(|e| e.into_inner());
        wait_for(&mut w, n as u64, rate, Instant::now())
    };
    if !wait.is_zero() {
        std::thread::sleep(wait.min(LONGEST_WAIT));
    }
}

/// A reader of what's being unpacked, kept to the pace's rate. Reading the decompressed bytes is
/// the same as writing them, and it works the same for a zip, a 7z or a tarball.
pub struct PacedRead<R>(pub R);

impl<R: Read> Read for PacedRead<R> {
    fn read(&mut self, buf: &mut [u8]) -> io::Result<usize> {
        let n = self.0.read(buf)?;
        take(n);
        Ok(n)
    }
}

/// Copies `from` into `to` in big pieces: one write per MiB instead of one per 8 KiB, which matters
/// most where every write is looked at (Windows Security). Kept to the pace's rate.
pub fn copy(from: &mut dyn Read, to: &mut dyn io::Write) -> io::Result<u64> {
    let mut buf = vec![0u8; COPY_PIECE];
    let mut total = 0u64;
    loop {
        let n = fill(from, &mut buf)?;
        if n == 0 {
            return Ok(total);
        }
        take(n);
        to.write_all(&buf[..n])?;
        total += n as u64;
    }
}

const COPY_PIECE: usize = 1 << 20;

/// Reads until `buf` is full or the reader ends.
fn fill(from: &mut dyn Read, buf: &mut [u8]) -> io::Result<usize> {
    let mut got = 0;
    while got < buf.len() {
        match from.read(&mut buf[got..]) {
            Ok(0) => break,
            Ok(n) => got += n,
            Err(e) if e.kind() == io::ErrorKind::Interrupted => continue,
            Err(e) => return Err(e),
        }
    }
    Ok(got)
}

// ---------- background priority ----------

/// The calling thread as background work until this is dropped. Unpacks run on a shared pool of
/// threads, so the thread's own priority comes back when it's done.
pub struct Background {
    #[cfg(any(target_os = "linux", target_os = "macos"))]
    was: i32,
}

/// None when the pace is Full, or the system said no (then it unpacks as it always did).
pub fn background() -> Option<Background> {
    if pace() == Pace::Full {
        return None;
    }
    os::begin()
}

impl Drop for Background {
    fn drop(&mut self) {
        os::end(self);
    }
}

#[cfg(windows)]
mod os {
    use super::Background;
    use windows::Win32::System::Threading::{GetCurrentThread, SetThreadPriority, THREAD_MODE_BACKGROUND_BEGIN, THREAD_MODE_BACKGROUND_END};

    pub fn begin() -> Option<Background> {
        // SAFETY: GetCurrentThread is a pseudo-handle for this thread; nothing is freed.
        let ok = unsafe { SetThreadPriority(GetCurrentThread(), THREAD_MODE_BACKGROUND_BEGIN) };
        ok.ok().map(|_| Background {})
    }

    pub fn end(_: &Background) {
        // SAFETY: as above.
        let _ = unsafe { SetThreadPriority(GetCurrentThread(), THREAD_MODE_BACKGROUND_END) };
    }
}

#[cfg(all(target_os = "linux", any(target_arch = "x86_64", target_arch = "aarch64")))]
mod os {
    use super::Background;
    use std::os::raw::{c_int, c_long};

    extern "C" {
        fn syscall(num: c_long, ...) -> c_long;
    }
    #[cfg(target_arch = "x86_64")]
    const SET: c_long = 251;
    #[cfg(target_arch = "x86_64")]
    const GET: c_long = 252;
    #[cfg(target_arch = "aarch64")]
    const SET: c_long = 30;
    #[cfg(target_arch = "aarch64")]
    const GET: c_long = 31;
    /// IOPRIO_WHO_PROCESS with id 0: the calling thread.
    const WHO_THREAD: c_int = 1;
    /// Best-effort class, lowest level (7). Idle would stall it for as long as anything reads.
    const LOW: c_int = (2 << 13) | 7;

    pub fn begin() -> Option<Background> {
        // SAFETY: ioprio_get/ioprio_set take plain integers and touch only this thread's priority.
        let was = unsafe { syscall(GET, WHO_THREAD, 0 as c_int) } as i32;
        if was < 0 {
            return None;
        }
        let set = unsafe { syscall(SET, WHO_THREAD, 0 as c_int, LOW) };
        (set == 0).then_some(Background { was })
    }

    pub fn end(b: &Background) {
        // SAFETY: as above.
        unsafe { syscall(SET, WHO_THREAD, 0 as c_int, b.was as c_int) };
    }
}

#[cfg(target_os = "macos")]
mod os {
    use super::Background;
    use std::os::raw::c_int;

    extern "C" {
        fn getiopolicy_np(iotype: c_int, scope: c_int) -> c_int;
        fn setiopolicy_np(iotype: c_int, scope: c_int, policy: c_int) -> c_int;
    }
    const DISK: c_int = 0;
    const THREAD: c_int = 1;
    const THROTTLE: c_int = 3;

    pub fn begin() -> Option<Background> {
        // SAFETY: plain integers; only this thread's disk policy changes.
        let was = unsafe { getiopolicy_np(DISK, THREAD) };
        if was < 0 {
            return None;
        }
        let set = unsafe { setiopolicy_np(DISK, THREAD, THROTTLE) };
        (set == 0).then_some(Background { was })
    }

    pub fn end(b: &Background) {
        // SAFETY: as above.
        unsafe { setiopolicy_np(DISK, THREAD, b.was) };
    }
}

#[cfg(not(any(windows, target_os = "macos", all(target_os = "linux", any(target_arch = "x86_64", target_arch = "aarch64")))))]
mod os {
    use super::Background;

    pub fn begin() -> Option<Background> {
        None
    }

    pub fn end(_: &Background) {}
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn unknown_or_unset_pace_names_are_balanced() {
        assert_eq!(Pace::from_name(""), Pace::Balanced);
        assert_eq!(Pace::from_name("something"), Pace::Balanced);
        assert_eq!(Pace::from_name("full"), Pace::Full);
        assert_eq!(Pace::from_name("gentle"), Pace::Gentle);
    }

    #[test]
    fn full_has_no_rate() {
        assert_eq!(Pace::Full.rate(), 0);
        assert!(Pace::Gentle.rate() < Pace::Balanced.rate());
    }

    #[test]
    fn a_window_waits_for_what_went_over_the_rate() {
        let start = Instant::now();
        let mut w = Window { since: None, bytes: 0 };
        // 100 bytes at 100 a second, at once: a second to wait.
        let wait = wait_for(&mut w, 100, 100, start);
        assert_eq!(wait, Duration::from_secs(1));
        // Half a second later, 50 more: due at 1.5 s, so a second still to wait.
        let wait = wait_for(&mut w, 50, 100, start + Duration::from_millis(500));
        assert_eq!(wait, Duration::from_secs(1));
    }

    #[test]
    fn a_quiet_window_starts_over() {
        let start = Instant::now();
        let mut w = Window { since: None, bytes: 0 };
        wait_for(&mut w, 1000, 100, start);
        let later = start + WINDOW_SPAN + Duration::from_millis(1);
        assert_eq!(wait_for(&mut w, 10, 100, later), Duration::from_millis(100));
    }

    #[test]
    fn copy_moves_everything_in_big_pieces() {
        struct Trickle(Vec<u8>, usize);
        impl Read for Trickle {
            fn read(&mut self, buf: &mut [u8]) -> io::Result<usize> {
                let n = (self.0.len() - self.1).min(buf.len()).min(7000);
                buf[..n].copy_from_slice(&self.0[self.1..self.1 + n]);
                self.1 += n;
                Ok(n)
            }
        }
        struct Counting(Vec<u8>, usize);
        impl io::Write for Counting {
            fn write(&mut self, b: &[u8]) -> io::Result<usize> {
                self.0.extend_from_slice(b);
                self.1 += 1;
                Ok(b.len())
            }
            fn flush(&mut self) -> io::Result<()> {
                Ok(())
            }
        }
        let data: Vec<u8> = (0..3 * COPY_PIECE + 5).map(|i| (i % 251) as u8).collect();
        let mut out = Counting(vec![], 0);
        let n = copy(&mut Trickle(data.clone(), 0), &mut out).unwrap();
        assert_eq!(n as usize, data.len());
        assert_eq!(out.0, data);
        assert_eq!(out.1, 4);
    }

    #[test]
    fn background_priority_comes_back_when_dropped() {
        // Where the system allows it, taking and dropping it twice works the same both times.
        let first = background().is_some();
        let second = background().is_some();
        assert_eq!(first, second);
    }
}
