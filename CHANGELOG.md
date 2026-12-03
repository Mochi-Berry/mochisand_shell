# Changelog — mochisand_shell

## 1.0.0 (2026-12-03) — rilis publik pertama

Rilis "maksimalin" sebelum diposting ke repo org:

- **Non-blocking IO**: `run()` tidak lagi memblokir event loop bot. Watchdog
  di-launch detached (`cmd /c start "" /b` via `mochinode.run`, kembali
  ~20–30 ms) dan hasil dipolling dari file tiap 300 ms lewat `setTimeout`.
  Di proses tanpa timer ada fallback spin singkat. Terukur: kode biasa
  selesai ~600–700 ms, `for(;;){}` dibunuh watchdog tepat pada batas waktu,
  bot tetap melayani pesan lain.
- **Portabilitas path**: semua path host/native dipindah ke `paths.js` dan
  bisa dioverride lewat env `BERRY_ENGINE_BIN`, `BERRY_MS_NODE_MODULES`,
  `BERRY_MS_MOCHI_MODULES`, `BERRY_MS_POWERSHELL`. `PACKAGE_ROOT` diturunkan
  dari `import.meta.url` (terukur tersedia di mbjs).
- **`export * from "pkg"` kini di-rewrite** (dibuang, tidak crash lagi).
- **Bentuk `mochisand_shell` plugin** (`export default handler;`) dikonfirmasi
  jalan (`↳ [function handler]`).
- Guard `existsSync` sebelum `readFileSync`/`unlinkSync` — menghilangkan
  TypeError native "readText could not open file" untuk file yang belum ada.
- Face host (`node_modules/mochisand_shell`) memakai path relatif
  `../../../mochi_modules/...` (tidak lagi hardcode E:/BerryBot).
- Selftest **100 PASS / 0 FAIL**; prodtest copy-and-run **9/9 ALL AS EXPECTED**.

### 0.1.0 (2026-12-03) — versi kerja awal

- Tiga lapis pertahanan: gate statis (`policy.js`), proses anak + watchdog
  PowerShell (`watch.ps1`), realm `mochisandbox` strict.
- Prefix `ms>>` (JS) dan `mst>>` (TS via `mbts_strip.exe`).
- Fetch HTTP native via `mochiws.dll.httpGet` (bukan `std.urlGet` yang pakai
  shell curl — command injection).
- Config knob `BERRY_MS_PUBLIC` + `BERRY_MS_ALLOWED`.
