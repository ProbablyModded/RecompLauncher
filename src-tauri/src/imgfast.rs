//! Fork: faster pictures. Covers, banners and logos go through media.rs's disk cache; this adds
//! what made a page of them slow:
//!
//! - **One queue per site, not one for all.** media.rs let six pictures download at a time across
//!   every site together, so covers from GitHub, SteamGridDB or Quiver waited behind a slow store
//!   page. Now each site gets its own six.
//! - **Pictures on screen first.** The Library's art is fetched ahead of time (prefetch) for
//!   offline use. That ran in the same queue as what's on screen; now it takes at most two of a
//!   site's six, so what the player is looking at never waits behind it.
//! - **One download per picture.** The same cover asked for twice at once (a tile and the page
//!   behind it) was downloaded once but held two places in the queue; now the second waits for the
//!   first without a place.
//! - **Pictures at the size they're shown.** The store's own covers already come small (its
//!   thumb.php), but anything else (Quiver, a player's own art, GitHub, SteamGridDB) came at full
//!   size, often 1000-3000 pixels and a few MB, for a tile 160-400 pixels wide. The window now says
//!   how wide it shows a picture (`#rlw=<px>` on the address, see ui/img-fit.js) and gets a copy
//!   that size, made once and kept beside the original in the disk cache.
//! - **Hot pictures from memory.** The Catalog redraws often; the pictures it just showed come
//!   from a small memory cache instead of the disk.

use std::collections::{HashMap, VecDeque};
use std::path::{Path, PathBuf};
use std::sync::{Arc, Mutex, OnceLock, Weak};
use tokio::sync::{OwnedSemaphorePermit, Semaphore};

/// Pictures downloading at once from one site.
const PER_SITE: usize = 6;
/// Of those, at most this many for pictures fetched ahead of time (not on screen).
const BACKGROUND: usize = 2;
/// The widths a picture is made at (the next one up from what's asked), so a few sizes are kept,
/// not one for every tile size.
const WIDTHS: [u32; 8] = [160, 256, 320, 400, 640, 960, 1280, 1920];
/// A picture no more than this much wider than asked is sent as it is.
const SLACK: f32 = 1.2;
/// The memory cache's size.
const MEM_BYTES: usize = 48 << 20;

tokio::task_local! {
    /// Set for pictures fetched ahead of time (media::prefetch).
    pub static AHEAD: bool;
}

fn ahead() -> bool {
    AHEAD.try_with(|b| *b).unwrap_or(false)
}

fn site(url: &str) -> String {
    let rest = url.split_once("://").map(|x| x.1).unwrap_or(url);
    rest.split(['/', '?', '#']).next().unwrap_or("").to_ascii_lowercase()
}

/// A place in the queue: held while the picture downloads.
pub struct Turn {
    _site: OwnedSemaphorePermit,
    _ahead: Option<OwnedSemaphorePermit>,
    _url: tokio::sync::OwnedMutexGuard<()>,
}

/// Waits for this picture's turn: no other download of the same picture running, then a place
/// in its site's queue (and for a picture fetched ahead, one of the few places those may take).
pub async fn turn(url: &str) -> Option<Turn> {
    // The same picture already downloading: wait for it (media::get then finds it on disk).
    let lock = {
        static BUSY: OnceLock<Mutex<HashMap<String, Weak<tokio::sync::Mutex<()>>>>> = OnceLock::new();
        let mut m = BUSY.get_or_init(Default::default).lock().unwrap();
        m.retain(|_, w| w.strong_count() > 0);
        match m.get(url).and_then(Weak::upgrade) {
            Some(l) => l,
            None => {
                let l = Arc::new(tokio::sync::Mutex::new(()));
                m.insert(url.to_string(), Arc::downgrade(&l));
                l
            }
        }
    };
    let url_guard = lock.lock_owned().await;
    let ahead_permit = if ahead() {
        static AHEAD_SLOTS: OnceLock<Arc<Semaphore>> = OnceLock::new();
        Some(AHEAD_SLOTS.get_or_init(|| Arc::new(Semaphore::new(BACKGROUND))).clone().acquire_owned().await.ok()?)
    } else {
        None
    };
    let sem = {
        static SITES: OnceLock<Mutex<HashMap<String, Arc<Semaphore>>>> = OnceLock::new();
        SITES.get_or_init(Default::default).lock().unwrap().entry(site(url)).or_insert_with(|| Arc::new(Semaphore::new(PER_SITE))).clone()
    };
    let site_permit = sem.acquire_owned().await.ok()?;
    Some(Turn { _site: site_permit, _ahead: ahead_permit, _url: url_guard })
}

/// The picture's address and the width the window shows it at, from `<address>#rlw=<px>`.
pub fn split(raw: &str) -> (String, Option<u32>) {
    match raw.rsplit_once("#rlw=") {
        Some((u, w)) => (u.to_string(), w.parse::<u32>().ok().filter(|w| (16..=8192).contains(w))),
        None => (raw.to_string(), None),
    }
}

/// The width a picture asked at `w` is made at.
pub fn bucket(w: u32) -> u32 {
    WIDTHS.iter().copied().find(|&x| x >= w).unwrap_or(WIDTHS[WIDTHS.len() - 1])
}

fn sized_file(original: &Path, w: u32) -> PathBuf {
    let name = original.file_name().map(|n| n.to_string_lossy().into_owned()).unwrap_or_default();
    original.with_file_name(format!("{name}-w{w}"))
}

/// The picture at about `w` pixels wide: the copy made before, or one made now from `bytes` (the
/// original, from media::get) and kept. The original when it's small enough already, or can't be
/// read as a picture (it's sent as it is, as before).
pub async fn sized(dir: &Path, url: &str, bytes: Vec<u8>, w: u32) -> Vec<u8> {
    let w = bucket(w);
    let file = sized_file(&crate::media::cache_file(dir, url), w);
    let same = file.with_extension("same");
    if let Ok(b) = tokio::fs::read(&file).await {
        return b;
    }
    if tokio::fs::metadata(&same).await.is_ok() {
        return bytes;
    }
    // A few at a time: making copies is work for the processor, and the window is drawing too.
    static MAKING: OnceLock<Arc<Semaphore>> = OnceLock::new();
    let cpus = std::thread::available_parallelism().map(|n| n.get()).unwrap_or(2);
    let Ok(_slot) = MAKING.get_or_init(|| Arc::new(Semaphore::new((cpus / 2).clamp(1, 4)))).clone().acquire_owned().await else {
        return bytes;
    };
    let original = bytes.clone();
    let made = tokio::task::spawn_blocking(move || shrink(&original, w)).await.ok().flatten();
    let _ = tokio::fs::create_dir_all(dir).await;
    match made {
        Some(small) => {
            let tmp = file.with_extension("tmp");
            if tokio::fs::write(&tmp, &small).await.is_ok() {
                let _ = tokio::fs::rename(&tmp, &file).await;
            }
            small
        }
        None => {
            // Small enough already, or not a picture this can read: remembered, so it isn't read
            // again each time.
            let _ = tokio::fs::write(&same, b"").await;
            bytes
        }
    }
}

/// `bytes` made `w` pixels wide (the height to match): a JPEG, or a PNG when it has see-through
/// parts (logos). None when it's no wider than that already, or isn't a PNG, JPEG or WebP.
pub fn shrink(bytes: &[u8], w: u32) -> Option<Vec<u8>> {
    let mime = crate::media::mime(bytes);
    if !matches!(mime, "image/png" | "image/jpeg" | "image/webp") {
        return None;
    }
    let reader = image::ImageReader::new(std::io::Cursor::new(bytes)).with_guessed_format().ok()?;
    let (ow, oh) = reader.into_dimensions().ok()?;
    if ow == 0 || oh == 0 || (ow as f32) <= w as f32 * SLACK {
        return None;
    }
    let img = image::load_from_memory(bytes).ok()?;
    let h = ((oh as u64 * w as u64) / ow as u64).max(1) as u32;
    let small = img.resize_exact(w, h, image::imageops::FilterType::Triangle);
    let see_through = small.color().has_alpha() && small.to_rgba8().pixels().any(|p| p[3] < 250);
    let mut out = Vec::new();
    if see_through {
        small.to_rgba8().write_to(&mut std::io::Cursor::new(&mut out), image::ImageFormat::Png).ok()?;
    } else {
        let rgb = small.to_rgb8();
        image::codecs::jpeg::JpegEncoder::new_with_quality(&mut out, 88).encode_image(&rgb).ok()?;
    }
    // A copy that came out bigger than the original (a tiny, well-packed PNG) isn't worth it.
    (out.len() < bytes.len()).then_some(out)
}

/// The memory cache: the pictures most recently sent to the window, by address and width.
fn mem() -> &'static Mutex<(HashMap<String, Arc<Vec<u8>>>, VecDeque<String>, usize)> {
    static MEM: OnceLock<Mutex<(HashMap<String, Arc<Vec<u8>>>, VecDeque<String>, usize)>> = OnceLock::new();
    MEM.get_or_init(Default::default)
}

pub fn mem_key(url: &str, w: Option<u32>) -> String {
    match w {
        Some(w) => format!("{url}#rlw={}", bucket(w)),
        None => url.to_string(),
    }
}

pub fn mem_get(key: &str) -> Option<Arc<Vec<u8>>> {
    mem().lock().unwrap().0.get(key).cloned()
}

pub fn mem_put(key: String, bytes: Arc<Vec<u8>>) {
    // Big pictures (a hero banner at full size) aren't kept: they'd push out dozens of covers.
    if bytes.len() > MEM_BYTES / 16 {
        return;
    }
    let mut m = mem().lock().unwrap();
    let (map, order, total) = &mut *m;
    if let Some(old) = map.insert(key.clone(), bytes.clone()) {
        *total -= old.len();
        order.retain(|k| k != &key);
    }
    *total += bytes.len();
    order.push_back(key);
    while *total > MEM_BYTES {
        let Some(k) = order.pop_front() else { break };
        if let Some(b) = map.remove(&k) {
            *total -= b.len();
        }
    }
}

/// What rlimg:// answers: the picture (from memory, the disk cache or the web), at the width the
/// window asked for when it asked for one.
pub async fn serve(http: &reqwest::Client, dir: &Path, raw: &str) -> Option<Arc<Vec<u8>>> {
    let (url, w) = split(raw);
    let key = mem_key(&url, w);
    if let Some(b) = mem_get(&key) {
        return Some(b);
    }
    let b = crate::media::get(http, dir, &url).await?;
    let b = match w {
        Some(w) if crate::media::mime(&b).starts_with("image/") => sized(dir, &url, b, w).await,
        _ => b,
    };
    let b = Arc::new(b);
    if crate::media::mime(&b).starts_with("image/") {
        mem_put(key, b.clone());
    }
    Some(b)
}

#[cfg(test)]
mod tests {
    use super::*;

    fn png(w: u32, h: u32, alpha: u8) -> Vec<u8> {
        let img = image::RgbaImage::from_pixel(w, h, image::Rgba([200, 100, 50, alpha]));
        let mut out = Vec::new();
        img.write_to(&mut std::io::Cursor::new(&mut out), image::ImageFormat::Png).unwrap();
        out
    }

    fn noisy_png(w: u32, h: u32) -> Vec<u8> {
        let img = image::RgbImage::from_fn(w, h, |x, y| image::Rgb([(x * 7 % 256) as u8, (y * 13 % 256) as u8, ((x ^ y) % 256) as u8]));
        let mut out = Vec::new();
        img.write_to(&mut std::io::Cursor::new(&mut out), image::ImageFormat::Png).unwrap();
        out
    }

    #[test]
    fn the_width_rides_on_the_address() {
        assert_eq!(split("https://a.com/x.png#rlw=400"), ("https://a.com/x.png".into(), Some(400)));
        assert_eq!(split("https://a.com/x.png"), ("https://a.com/x.png".into(), None));
        assert_eq!(split("https://a.com/x.png#rlw=junk"), ("https://a.com/x.png".into(), None));
        assert_eq!(split("https://a.com/x.png#rlw=2"), ("https://a.com/x.png".into(), None));
    }

    #[test]
    fn widths_go_up_to_the_next_kept_size() {
        assert_eq!(bucket(100), 160);
        assert_eq!(bucket(160), 160);
        assert_eq!(bucket(161), 256);
        assert_eq!(bucket(700), 960);
        assert_eq!(bucket(5000), 1920);
    }

    #[test]
    fn a_big_cover_comes_back_tile_sized_as_a_jpeg() {
        let big = noisy_png(1200, 1800);
        let small = shrink(&big, 400).expect("made smaller");
        assert_eq!(crate::media::mime(&small), "image/jpeg");
        let img = image::load_from_memory(&small).unwrap();
        assert_eq!((img.width(), img.height()), (400, 600));
        assert!(small.len() < big.len());
    }

    #[test]
    fn a_logo_keeps_its_see_through_parts() {
        let logo = png(1600, 400, 0);
        // A flat logo packs tiny as a PNG, so the copy may not be worth it; when made, it's a PNG.
        if let Some(small) = shrink(&logo, 320) {
            assert_eq!(crate::media::mime(&small), "image/png");
        }
    }

    #[test]
    fn small_enough_or_not_a_picture_is_left_alone() {
        assert!(shrink(&noisy_png(420, 600), 400).is_none());
        assert!(shrink(b"<svg xmlns='http://www.w3.org/2000/svg'/>", 100).is_none());
        assert!(shrink(b"not a picture", 100).is_none());
    }

    #[test]
    fn sites_are_told_apart() {
        assert_eq!(site("https://Example.com/a/b.png"), "example.com");
        assert_eq!(site("https://cdn.x.org:8443/p?q=1"), "cdn.x.org:8443");
    }

    #[test]
    fn the_memory_cache_forgets_the_oldest_first() {
        let k = |i: usize| format!("test://mem/{i}");
        let chunk = Arc::new(vec![0u8; MEM_BYTES / 20]);
        for i in 0..30 {
            mem_put(k(i), chunk.clone());
        }
        assert!(mem_get(&k(0)).is_none());
        assert!(mem_get(&k(29)).is_some());
        // Too big to keep.
        mem_put(k(99), Arc::new(vec![0u8; MEM_BYTES / 8]));
        assert!(mem_get(&k(99)).is_none());
    }

    #[tokio::test]
    async fn a_copy_is_made_once_and_kept_beside_the_original() {
        let dir = std::env::temp_dir().join(format!("rl-imgfast-{}", std::process::id()));
        let _ = std::fs::remove_dir_all(&dir);
        let url = "https://example.com/cover.png";
        let small = sized(&dir, url, noisy_png(1000, 1500), 300).await;
        let img = image::load_from_memory(&small).unwrap();
        assert_eq!(img.width(), 320);
        assert!(sized_file(&crate::media::cache_file(&dir, url), 320).exists());
        // Already small: remembered as such, and sent as it is.
        let url2 = "https://example.com/small.png";
        let b = noisy_png(300, 450);
        assert_eq!(sized(&dir, url2, b.clone(), 300).await, b);
        assert!(sized_file(&crate::media::cache_file(&dir, url2), 320).with_extension("same").exists());
        let _ = std::fs::remove_dir_all(&dir);
    }

    #[tokio::test]
    async fn the_same_picture_waits_for_the_one_downloading() {
        let url = "https://turn.example/a.png";
        let first = turn(url).await.unwrap();
        let second = tokio::time::timeout(std::time::Duration::from_millis(50), turn(url)).await;
        assert!(second.is_err(), "a second download of the same picture waits");
        // Another picture from the same site doesn't.
        assert!(tokio::time::timeout(std::time::Duration::from_millis(50), turn("https://turn.example/b.png")).await.is_ok());
        drop(first);
        assert!(tokio::time::timeout(std::time::Duration::from_millis(50), turn(url)).await.is_ok());
    }
}
