# mochisand_shell

**Playground Aman** untuk BerryBot — "pasir kerang"-nya framework isolasi:
kode user boleh main di area kecil yang aman, `import` + download tetap boleh,
tapi OS/terminal/fs **ditolak keras**.

Prefix chat:

- `ms>> <javascript>` — JavaScript
- `mst>> <typescript>` — TypeScript (type dihapus, tanpa type checking)

Kosongkan kode (`ms>>` saja) untuk banner; `/menu` juga mencantumkannya.

## Yang boleh vs yang ditolak

| boleh | ditolak |
|---|---|
| `import fetch from "node-fetch"` | `mbjs:std` / `mbjs:*` (popen/writeFile/getenv) |
| `fetch(url)` HTTP native (tanpa shell) | `fs` / `os` / `process` / `child_process` |
| `await`, Promise, JSON, Math, Date, RegExp | semua module host `mochi*` (mochinode, mochifs, mochifetch, …) |
| `console.log` / `print` | path absolut/relatif/URL sebagai specifier |
| TypeScript (anotasi type, enum, interface, class generik) | `require()` / `eval()` / `new Function()` / `WebAssembly` |
| `export default <expr>` (→ hasil run) | dynamic import dengan specifier dinamis `import(x)` |
| `export const/function/class` (keyword dibuang) | `export * as ns from` (belum di-rewrite; jarang) |
| `export * from "pkg"` (dibuang, tak crash) | — |
| multi-line / paste besar dalam satu pesan | — |

Catatan: string deny lama `ditolak: sandbox memblokir process/fs/os/require/
import/globalThis/fetch/WebAssembly` milik **`mochiberry/sandbox.js`** (prefix
`->>` / `>>`), BUKAN paket ini. Jika muncul di `ms>>`/`mst>>`, itu bug.

## Arsitektur — tiga lapis

```
chat: ms>> kode
  │
  ├─ LAPIS 1  policy.js checkSource        (proses bot, statis)
  ├─ LAPIS 2  script/index.js spawnAndCollect
  │             → watch.ps1 (Start-Process + WaitForExit + Kill per-PID)
  │                 → mbjs.exe -m sandbox/runner.mjs   (cwd terkunci)
  └─ LAPIS 3  runner.mjs: realm mochisandbox strict:true
                rewrite import → binding global
                prefetch URL literal via mochiws.dll.httpGet
                runAsync(user code) → protokol MS_*
```

Hasil dibaca kembali dari file redirect (bukan stdout) lewat
`mochifs.readFileSync`, lalu `interpret()` menerjemahkan protokol:

- `MS_OUT <baris>` — output `console.log`
- `MS_RESULT <baris>` — nilai akhir
- `MS_ERROR <baris>` — exception realm
- `MS_NO_WATCHDOG` — PowerShell tak tersedia (tanpa batas waktu)

Batas waktu: default 25 detik, dibatasi 1–120 detik.

## Non-blocking IO

`run()` TIDAK memblokir event loop bot. Watchdog di-launch **detached**
(`cmd /c start "" /b` via `mochinode.run` — balik ~20–30 ms), lalu hasil
dipolling dari file tiap 300 ms lewat `setTimeout` sampai watchdog menulis
status. Selama `ms>>` jalan, bot tetap melayani pesan lain. Watchdog tetap
membunuh child pada batas waktu (`timedOut:true` + `killed:true`).

Di proses **tanpa** timer (mis. selftest CLI tanpa `mochiglobals`), fallback
spin singkat dipakai — child tetap proses terpisah dan tetap dibunuh watchdog;
hanya pengambilan hasil yang busy-wait (tidak ada event loop).

## Cara kerja `fetch`

Realm QuickJS **tidak punya event loop**, jadi `await fetch(url)` akan
menggantung selamanya. Karena itu URL **literal** di kode user diekstrak
(`bridge.js extractFetchUrls`), di-prefetch host lewat `mochiws.dll.httpGet`
(native, **bukan** `std.urlGet` yang membangun `curl -s -i -- <url>` via shell
— command injection), lalu disuntikkan sebagai `__ms_res_json__`. Di dalam
realm, `fetch()` membaca peta itu.

**Batasan jujur:** URL yang dirakit saat runtime (`const u = base + q`) tidak
ter-prefetch → respons `status:0` dan `json()` melempar pesan jelas
("URL tidak di-prefetch host"). Pakai string literal.

`mst>>`: source `.ts` dibersihkan lebih dulu oleh `bin/mbts_strip.exe`
(eraser asli mbjs, byte-offset preserving) — realm menerima JS murni. Gate
policy dijalankan dua kali: sebelum dan sesudah strip.

## Konfigurasi

Dua kunci env/config BerryBot:

- `BERRY_MS_PUBLIC` — `'1'` (default) semua user boleh main di playground;
  selain itu owner saja.
- `BERRY_MS_ALLOWED` — daftar paket yang boleh di-import, dipisah koma
  (default: `node-fetch`). **Jujur**: setiap paket yang lolos tetap dilayani
  shim fetch yang sama — realm tidak punya module loader, jadi kunci ini
  mengatur *apa yang boleh disebut*, bukan memuat kode paket sungguhan.

## Ekspor (pola plugin)

Realm mengeksekusi **string**, bukan module — `export default handler;`
sama-sama mati dengan "unsupported keyword: export" kalau tidak di-rewrite.
`bridge.js` mengubah:

- `export default <expr>;` → `globalThis.__ms_result__ = <expr>;`
  (jadi `↳ [function handler]` muncul sebagai hasil run)
- `export const/let/var/function/class …` → keyword `export` dibuang
- `export { a, b };` → dibuang (binding sudah lokal)
- `export { a as default };` → `globalThis.__ms_result__ = a;`
- `export * from "pkg";` → dibuang (realm tak punya module loader, jadi tak
  ada binding yang bisa di-re-export; dibiarkan kalau tidak → "unsupported
  keyword: export")

Ini membuat bentuk plugin WA (handler + `handler.help/tags/command` +
`export default`) jalan apa adanya.

## Portabilitas

Path host/native tidak lagi di-hardcode ke instalasi BerryBot ini. Semua
resolusi ada di `paths.js` dan bisa dioverride lewat env:

| env | default (instalasi ini) | dipakai untuk |
|---|---|---|
| `BERRY_ENGINE_BIN` | `E:/bcf/mochiberry/build_manual/mbjs.exe` | proses anak (runner) |
| `BERRY_MS_NODE_MODULES` | `E:/BerryBot/node_modules` | `mochifs` / `mochinode` |
| `BERRY_MS_MOCHI_MODULES` | `E:/BerryBot/mochi_modules` | `mochisandbox.dll` / `mochiws.dll` |
| `BERRY_MS_POWERSHELL` | `C:/Windows/System32/WindowsPowerShell/v1.0/powershell.exe` | watchdog |

`PACKAGE_ROOT` diturunkan dari `import.meta.url` (terukur: `import.meta` ada
di mbjs dan membawa path file modul), jadi seluruh isi paket ikut pindah ke
mana pun modul ditempatkan. Env dibaca `process.env` lalu `std.getenv`
(cadangan) — di mbjs keduanya bisa berbeda.

## Pengujian

```bash
cd /e/BerryBot
E:/bcf/mochiberry/build_manual/mbjs.exe -m mochiberry/selftest.js
```

Section `mochisand_shell (ms>> / mst>>)`: 19 check (banner, semua-user, JSON,
`import node-fetch` BOLEH, string deny lama TIDAK muncul, tolak fs/mbjs:*/eval/
dynamic-import, TS jalan, TS tetap tolak fs, fetch nyata `st=200`, bentuk
plugin `export default handler`, allowlist dinamis). Diukur 2026-12-03:
**100 PASS / 0 FAIL** untuk seluruh selftest (termasuk cluster ffmpeg/stiker
yang dulu 6 FAIL karena `cmd` tak ada di PATH — lihat rule 5 SKILL.md).

Terukur juga di luar selftest: `for(;;){}` dibunuh watchdog pada batas waktu
(`killed:true`), loop TS juga.