'use strict';
// Fork: pictures at the size they're shown. The store's own covers already come small (thumbOf
// asks its thumb.php), but covers from anywhere else (Quiver, the player's own, GitHub,
// SteamGridDB) came at full size for a tile a few hundred pixels wide. This marks the address with
// the width wanted (#rlw=<px>, never sent to the site); the launcher's picture cache makes a copy
// that size once and keeps it (src-tauri/src/imgfast.rs).
// Same widths as imgfast.rs's WIDTHS, so the window asks only for sizes that are kept.
const FIT_W = [160, 256, 320, 400, 640, 960, 1280, 1920];
function fitOf(u, w) {
  const s = String(u || '');
  if (!/^https?:\/\//i.test(s) || s.includes('#')) return u;
  const px = Number(w) || 400;
  const want = FIT_W.find((x) => x >= px) || FIT_W[FIT_W.length - 1];
  return `${s}#rlw=${want}`;
}
