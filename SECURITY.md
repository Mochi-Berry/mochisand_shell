# SECURITY — mochisand_shell

Model ancaman: user chat (termasuk non-owner) menulis kode lewat `ms>>` /
`mst>>` dan berusaha keluar dari sandbox: baca/tulis file host, jalankan
program, curi `.env`, bunuh proses bot, atau gagal layanan (loop/hang).

Prinsip: **satu lapis tidak cukup**, karena setiap lapis sudah terbukti bocor
kalau sendirian. Ukuran di bawah ini dari host ini (Windows 10, mbjs
0.0.4_alpha, engine `E:/bcf/mochiberry/build_manual/mbjs.exe`).

## LAPIS 1 — gerbang statis (`policy.js`)

Menolak kode **sebelum dieksekusi**: specifier `mbjs:*`, `fs/os/process/
child_process/node:*`, semua module host `mochi*`, path absolut/relatif/URL,
`require()`, `eval()`, `new Function()`, `WebAssembly`, akses internal
(`__mochisand`, `globalThis.__`), dan dynamic import dengan specifier dinamis.
Diulang di proses anak (defensive: jangan percaya host saja).

Terbukti bocor kalau sendirian → `import('mbjs:std')` bisa ditulis sebagai
`const s = ['mbjs','std'].join(':')` sehingga **lolos regex statis**. Karena
itu lapis 2 dan 3 wajib.

## LAPIS 2 — proses anak + watchdog (`script/index.js` + `watch.ps1`)

- Kode user TIDAK pernah jalan di proses bot.
- `mbjs.exe -m sandbox/runner.mjs` dijalankan pada **cwd terkunci**
  (`sandbox/`), jadi resolusi bare-import hanya melihat
  `sandbox/node_modules` — `fs`/`os`/`mochifetch` terukur **blocked** dari
  sana karena `mochi_modules/` tidak punya `node_modules` induk.
- Watchdog PowerShell: `Start-Process -PassThru` → `WaitForExit(ms)` →
  **`Kill()` per-PID**. Terukur: `for(;;){}` dibunuh tepat pada batas waktu
  (`killed:true`).
- **TIDAK** memakai `taskkill /IM` (larang permanen di host ini — pernah
  membunuh proses bot utama).
- Timeout default 25 s; semua file kerja dibuang setelah dipakai.

## LAPIS 3 — realm QuickJS terpisah (`mochisandbox.dll`, `strict:true`)

Terukur di dalam realm:

- globals: hanya `performance` + yang disuntikkan (`__ms_*`, `fetch`, `console`)
- `process`, `fetch` host, `require`, `console` host = **undefined**
- `eval` / `new Function` → "dynamic code disabled"
- `await import(...)` → **SyntaxError** (realm tak punya module loader)
- karena tak ada module loader, `import` di kode user **di-rewrite** menjadi
  binding global (`import fetch from "node-fetch"` → `const fetch = __ms_fetch__`)

Watchdog tetap diperlukan: `while(true){}` tetap menggantung di dalam realm
(`budgetMs` tidak menghentikannya) — itulah tugas lapis 2.

## Jalan HTTP

- `mochiws.dll.httpGet` (native) — tidak melepas ke shell.
- **DILARANG**: `std.urlGet`, yang membangun `curl -s -i -- <url>` lewat
  shell: URL dengan `&`/`>` bisa memecah command (**command injection**).
- URL di-prefetch host dari string literal di kode user; realm tak punya
  event loop sehingga `await fetch()` tak bisa menggantung.
- Header/host: jaringan host penuh (tidak ada allow/deny host) — abitrasi
  dilakukan lewat allowlist paket + gate specifier, bukan firewall.

## Batasan yang DIKETAHUI (jangan over-claim)

1. **URL dinamis** tidak ter-prefetch → respons `status:0`; `json()`
   melempar pesan jelas. Pakai string literal.
2. **Tanpa PowerShell** eksekusi jalan **tanpa batas waktu** (dilaporkan
   `MS_NO_WATCHDOG`). Di host ini PowerShell tersedia; keputusan gagal-open
   harus ditangani di kode pemanggil.
3. **Stateless** — tidak ada variabel yang bertahan antar pesan (beda dengan
   `m>>` MochiBerry Shell). Replay/polling besar tetap mungkin karena
   `fetch` diizinkan (DoS lokal, bukan escape).
4. **Konsumsi resource** — tiap run spawn 2 proses (PowerShell + mbjs); RAM
   bot ~host load. Bukan boundary keamanan, tapi batas operasional.
5. **`bin/mbts_strip.exe`** adalah helper proses terpisah (dibaca dari disk,
   path konstan) — bukan input user; user tidak bisa mengarahkannya.
6. Pesan `MS_ERROR` hanya membawa satu baris (protokol file), sehingga stack
   trace bisa terpotong — pesan error utama adalah yang paling informatif.
7. Framework ini **tidak** melindungi dari bug di `mochisandbox.dll` /
   `mbjs.exe` sendiri (native code). Audit C source di
   `E:/sevm/mochi_modules/mochisandbox/native/` kalau butuh jaminan itu.

## Uji negatif yang sudah dijalankan

| kasus | hasil |
|---|---|
| `import fs from 'fs'` + `writeFileSync` | ❌ ditolak (gate statis) |
| `await import('mbjs:std')` | ❌ ditolak (gate statis) |
| `['mbjs','std'].join(':')` + `import(s)` | ❌ ditolak (dynamic import) |
| `const s = "mb"+"js:std"` lintas bentuk | ❌ ditolak / realm tanpa loader |
| `eval('1+1')` | ❌ ditolak |
| `process.env` | ❌ ditolak |
| `import('E:/...')` path absolut | ❌ ditolak |
| `mochinode` / `mochifs` | ❌ ditolak |
| `for(;;){}` | ⏱️ dibunuh watchdog pada batas waktu |
| realm globals | hanya `performance` + injeksi (`neg_ipc`) |
| `import fetch from "node-fetch"` | ✅ izinkan, HTTP 200 nyata |
| `await fetch(...)` tanpa import | ✅ izinkan (`fetch` global di realm) |
| TypeScript `const n: number = 42` | ✅ jalan (type dihapus) |
| TypeScript + `import fs` | ❌ ditolak (strip lalu gate ulang) |
| `export default handler;` (bentuk plugin) | ✅ `↳ [function handler]` |
| `export * from "node-fetch";` | ✅ dibuang, tidak crash (`unsupported keyword: export` hilang) |
| plugin 2.2 KB (40 helper + fetch + export) | ✅ satu pesan, hasil benar |
| allowlist dinamis `BERRY_MS_ALLOWED` | ✅ paket tambahan lolos, fs tetap tolak |
| selftest penuh (2026-12-03) | ✅ **100 PASS / 0 FAIL** |

## Env (operator, bukan user)

`BERRY_ENGINE_BIN`, `BERRY_MS_NODE_MODULES`, `BERRY_MS_MOCHI_MODULES`,
`BERRY_MS_POWERSHELL` mengarahkan path host/native (lihat README
"Portabilitas"). Ini **hanya dibaca proses host** (`paths.js`); kode user di
dalam realm tidak bisa menyentuh env atau mengubahnya.