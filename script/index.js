/*
 * mochisand_shell/script/index.js — implementasi mochisand_shell.
 *
 * "Playground Aman" (prefix `ms>>` dan `mst>>` di BerryBot):
 *   - import & download BOLEH (node-fetch, fetch() HTTP native)
 *   - OS/terminal/fs/read/write DITOLAK
 *
 * TIGA LAPIS PERTAHANAN (semua terukur pada mbjs 0.0.4_alpha, 2026-12-03):
 *
 *   LAPIS 1 — gerbang statis (policy.js checkSource).
 *     Menolak kode yang memakai mbjs:*, fs/os/process/child_process,
 *     module mochi* host, path absolut/relatif, require/eval/Function/WASM.
 *
 *   LAPIS 2 — proses anak + watchdog keras.
 *     Code user TIDAK pernah jalan di proses bot. Ia dijalankan oleh
 *     `mbjs.exe -m runner.mjs` pada cwd terkunci (sandbox/), dengan batas
 *     waktu keras lewat PowerShell Start-Process/WaitForExit/Kill (per-PID;
 *     BUKAN taskkill /IM, yang dulu pernah membunuh proses bot).
 *     Karena resolusi bare-import TIDAK walk-up dari cwd, user hanya bisa
 *     resolve paket yang secara fisik ada di sandbox/node_modules.
 *
 *   LAPIS 3 — realm mochisandbox (QuickJS runtime+context terpisah).
 *     User code dieksekusi di dalam realm baru, bukan process host.
 *     Terukur di dalam realm: globals hanya `performance` + yang
 *     disuntikkan; process/fetch/console/fs = undefined;
 *     eval/new Function = "dynamic code disabled"; await import(...) =
 *     SyntaxError; loop tak berujung dibunuh watchdog LAPIS 2.
 *
 * Kapabilitas yang disediakan (contoh jembatan, bukan module loader):
 *   - fetch(url)  -> prefetch oleh host lewat mochiws.dll.httpGet, disuntik
 *     ke realm sebagai global __ms_fetch__.
 *   - `import fetch from "node-fetch"` di-rewrite menjadi
 *     `const fetch = __ms_fetch__` (lihat bridge.js rewriteImports).
 *   - console.log / print -> dikumpulkan di realm, dicetak host setelah
 *     eksekusi.
 *
 * BATAS YANG SUDAH UKUR (jujur, tidak dihias):
 *   - URL dinamis (concatenated/variable) tidak bisa di-prefetch, jadi
 *     fetch-nya mengembalikan objek "tidak di-prefetch".
 *   - watchdog memakai PowerShell; kalau PowerShell tidak tersedia, runner
 *     tetap jalan tapi tanpa batas waktu (dilaporkan sebagai MS_NO_WATCHDOG).
 *
 * KUMPULAN UKURAN yang mengarahkan implementasi ini:
 *   - run() realm mengembalikan JSON-encoded string -> parse DUA kali.
 *   - mochifs.readFile mengembalikan Promise; readFileSync mengembalikan string.
 *   - exec() process.js membungkus `cmd /v:on /c "<cmd>"`; cmd perlu PATH.
 *   - Di mbjs, literal '\\' di string HILANG (C:\Windows -> C:Windows) —
 *     jadi path backslash HARUS dibangun lewat String.fromCharCode(92).
 *   - std.popen butuh ArrayBuffer (bukan Uint8Array) untuk argumen buffer.
 *   - PowerShell langsung via popen jalan; cmd.exe /c via popen TIDAK jalan
 *     ("the syntax of the command is incorrect") — jadi watchdog pakai PS.
 */
import { writeFileSync, mkdirSync } from 'fs';
import * as policyMod from '../policy.js';
import * as paths from '../paths.js';

/* ---------- konfigurasi (dari paths.js; env-drivable, default BerryBot) --- */
export const MBJS = paths.MBJS;
export const POWER_SHELL = paths.POWER_SHELL;
export const PACKAGE_ROOT = paths.PACKAGE_ROOT;
export const SANDBOX_DIR = paths.SANDBOX_DIR;
export const RUNNER_FILE = paths.RUNNER_FILE;
export const WATCH_PS1 = paths.WATCH_PS1;
export const DEFAULT_TIMEOUT_MS = 25000;

/* mochinode/mochifs di-load lazy lewat path dari paths.js (dulu static
   import dengan path absolut E:/BerryBot — sekarang portabel). */
let _mochinode = null;
async function getMochinode() {
    if (!_mochinode) _mochinode = await import(paths.MOCHINODE_FILE);
    return _mochinode;
}
let _mochifs = null;
async function getMochifs() {
    if (!_mochifs) _mochifs = await import(paths.MOCHIFS_FILE);
    return _mochifs;
}

/* Backslash aman: literal '\\' di mbjs dibuang oleh engine (terukur),
   jadi path Windows dibangun per-karakter. */
const BS = String.fromCharCode(92);
function winPath(p) {
    return String(p).replace(/\//g, BS);
}

/** Encode arg untuk command line PowerShell. Path tanpa spasi tidak perlu
 *  quote; untuk argumen yang berisi spasi (mis. -ArgLine) pakai double
 *  quote dan escape internal. (Terukur: PowerShell -File MENOLAK single
 *  quote — path harus bare atau double-quote.) */
function psQuote(s) {
    const t = String(s);
    if (t.indexOf(' ') < 0) return t; // tidak ada spasi -> bare
    return '"' + t.replace(/"/g, '\\"') + '"';
}

/** Bersihkan path dari karakter yang bisa jadi command injection. */
function cleanForCmd(p) {
    return String(p).replace(/[^A-Za-z0-9._\-:\\/@+~()]/g, '');
}

/* ---------- HTTP native ---(...): mochiws.dll, tanpa shell ------------- */
let _native = null;
async function nativeGet(url) {
    if (!_native) {
        const { loadNative } = await getMochinode();
        _native = await loadNative('mochiws.dll', paths.MOCHI_MODULES);
    }
    const raw = String(_native.httpGet(String(url)));
    const statusKey = '"status":';
    const at = raw.indexOf(statusKey);
    const status = at >= 0 ? Number(raw.slice(at + statusKey.length, raw.indexOf(',', at))) : 0;
    const ok = raw.indexOf('"ok":true') >= 0;
    const bodyKey = '"bodyHex":"';
    const bAt = raw.indexOf(bodyKey);
    const bodyHex = bAt >= 0 ? raw.slice(bAt + bodyKey.length, raw.indexOf('"', bAt + bodyKey.length)) : '';
    let body = '';
    for (let i = 0; i + 1 < bodyHex.length; i += 2) {
        body += String.fromCharCode(parseInt(bodyHex.slice(i, i + 2), 16) || 0);
    }
    return { status, ok: ok && status >= 200 && status < 300, body };
}

/* ---------- API publik -------------------------------------------------- */

export function policy() { return policyMod.policySummary(); }
export function allowedPackages() { return policyMod.ALLOWED_PACKAGES.slice(); }
export { ALLOWED_PACKAGES, checkSource, checkSpecifier, extractSpecifiers } from '../policy.js';

export function banner(mode) {
    return [
        'mochisand_shell 0.1.0 — Playground Aman (ms>> / mst>>)',
        'mode: ' + (mode === 'ts' ? 'TypeScript' : 'JavaScript'),
        'boleh : import ' + policyMod.ALLOWED_PACKAGES.join(', ') + ', fetch() HTTP, async/await',
        'tolak : OS/terminal/fs, mbjs:*, module mochi*, require/eval/WebAssembly',
        'cwd   : ' + SANDBOX_DIR + ' (proses terisolah, timeout ' + DEFAULT_TIMEOUT_MS + ' ms)',
    ].join('\n');
}

export function helpText() {
    return [
        '*mochisand_shell — Playground Aman*',
        '• `ms>> <javascript>` — jalan di sandbox mochisand_shell',
        '• `mst>> <typescript>` — sama, pakai superset TypeScript mbts',
        '',
        '*boleh*',
        '• `import fetch from "node-fetch"`',
        '• `fetch(url)` — HTTP GET/JSON (native, tanpa shell)',
        '• async/await, Promise, JSON, Math, Date, RegExp',
        '',
        '*ditolak*',
        '• `mbjs:std` / `fs` / `os` / `process` / `child_process`',
        '• semua module `mochi*` host (mochinode, mochifs, …)',
        '• `require()` / `eval()` / `new Function()` / `WebAssembly`',
        '• import path absolut/relatif',
    ].join('\n');
}

/**
 * Jalankan satu potongan kode user.
 * @param {string} code source user
 * @param {{mode?:'js'|'ts', timeoutMs?:number, allowedPackages?:string[]}} [opts]
 * @returns {{printed:string, ok:boolean, result:string, error:string, killed:boolean, ms:number}}
 */
export async function run(code, opts) {
    const options = opts || {};
    const mode = options.mode === 'ts' ? 'ts' : 'js';
    const timeoutMs = Math.max(1000, Math.min(120000, Number(options.timeoutMs) || DEFAULT_TIMEOUT_MS));
    /* Allowlist bisa diberi pemanggil (BERRY_MS_ALLOWED di .env/config);
       kosong/array kosong = pakai default policy (node-fetch). */
    const allowedPackages = Array.isArray(options.allowedPackages) && options.allowedPackages.length
        ? options.allowedPackages.map(String) : policyMod.ALLOWED_PACKAGES;
    const text = String(code == null ? '' : code);
    if (!text.trim()) return { printed: '', ok: false, result: '', error: 'tidak ada kode', killed: false, ms: 0 };

    // LAPIS 1 — gerbang statis
    const gate = policyMod.checkSource(text, allowedPackages);
    if (!gate.ok) return { printed: '', ok: false, result: '', error: gate.reason, killed: false, ms: 0 };

    const startedAt = Date.now();
    try {
        const out = await spawnAndCollect(text, { mode, timeoutMs, allowedPackages });
        return Object.assign({ ms: Date.now() - startedAt }, out);
    } catch (e) {
        return {
            printed: '', ok: false, result: '',
            error: 'runner gagal: ' + String(e && e.message || e),
            killed: false, ms: Date.now() - startedAt,
        };
    }
}

/* ---------- spawn proses anak + watchdog -------------------------------- */

async function spawnAndCollect(text, opts) {
    const tag = Date.now() + '-' + Math.floor(Math.random() * 100000);
    const workDir = PACKAGE_ROOT + '/work';
    try { mkdirSync(workDir, { recursive: true }); } catch (e) { /* sudah ada */ }

    const payloadFile = workDir + '/payload-' + tag + '.json';
    const srcFile = workDir + '/code-' + tag + '.m';
    const outFile = workDir + '/out-' + tag + '.txt';
    const statusFile = workDir + '/status-' + tag + '.json';

    /* file (bukan arg CLI): arg CLI bisa kena re-encoding codepage cmd.exe,
       dan payload bisa besar. */
    writeFileSync(payloadFile, JSON.stringify({
        mode: opts.mode, timeoutMs: opts.timeoutMs, sourceFile: srcFile,
        allowedPackages: opts.allowedPackages || [],
    }), 'utf8');
    writeFileSync(srcFile, text, 'utf8');

    /* -Payload diteruskan ke mbjs.exe (runner membacanya dari scriptArgs),
       jadi ia masuk ke -ArgLine, bukan argumen watch.ps1.
       mst>> (TypeScript): mbjs punya `--superset=typescript` yang menghapus
       syntax type (tanpa type checking, seperti Bun/Deno). Kalau flag ini
       tidak diberikan, realm QuickJS menolak `const n: number = 2` dengan
       "missing initializer for variable" — sudah diukur. */
    const argLine = [
        '-m', cleanForCmd(RUNNER_FILE),
        '-Payload', cleanForCmd(payloadFile),
    ].concat(opts.mode === 'ts' ? ['--superset=typescript'] : []).join(' ');

    /* exec() dari mochinode membungkus perintah dengan `cmd /v:on /c ...`,
       dan `cmd` TIDAK ada di PATH mbjs (PATH-nya gaya Git-bash) -> selalu
       gagal dengan "'cmd' is not recognized". Jadi PowerShell dipanggil
       LANGSUNG lewat std.popen, tanpa cmd.exe. Terukur: popen +
       `PS -NoProfile -ExecutionPolicy Bypass -File <ps1> -Arg <nilai>` jalan,
       dan argumen dengan tanda kutip tunggal dibaca literal. */
    const psPath = winPath(POWER_SHELL);
    const psCmd = [
        psPath,
        '-NoProfile',
        '-ExecutionPolicy', 'Bypass',
        '-File', psQuote(WATCH_PS1),
        '-Exe', psQuote(MBJS),
        '-ArgLine', psQuote(argLine),
        '-Work', psQuote(SANDBOX_DIR),
        '-TimeoutMs', String(opts.timeoutMs),
        '-OutFile', psQuote(outFile),
        '-ResultFile', psQuote(statusFile),
    ].join(' ');

    /* NON-BLOCKING: watchdog di-launch DETACHED, lalu hasil di-POLL via
       timer. DULU `std.popen(psCmd)` sinkron + baca pipe => memblokir event
       loop bot sampai 25 detik (bot tak responsif ke pesan lain selama
       `ms>>` jalan — "blocked io"). Sekarang: spawn balik dalam ~20-30 ms
       (cmd /c start "" /b lewat mochinode.run), bot tetap melayani pesan,
       hasil dipolling dari file hasil tiap 300 ms sampai watchdog menulis
       status (ia sendiri membunuh child pada timeout, jadi kill tetap jalan).
       Terukur: launch 20 ms; status+out muncul ~600 ms untuk kode biasa;
       for(;;){} tetap timedOut+kill tepat pada batas waktu. */
    let psStdout = '';
    try {
        const mochinode = await getMochinode();
        mochinode.run(psCmd);
    } catch (e) {
        return { printed: '', ok: false, result: '', error: 'spawn watchdog gagal: ' + String(e && e.message || e), killed: false };
    }

    /* Baca hasil: mochifs.readFileSync MANGE-THROW ("readText could not open
       file") kalau file belum ada, jadi dibungkus. Poll via setTimeout supaya
       event loop bot tetap mengalir; poll dibatasi timeoutMs + grace. */
    const fsHost = await getMochifs();
    const readMaybe = (p) => {
        try {
            if (typeof fsHost.existsSync === 'function' && !fsHost.existsSync(p)) return '';
            const v = fsHost.readFileSync(p);
            if (v == null) return '';
            const s = String(v);
            return (s === 'undefined' || s === '') ? '' : s;
        } catch (e) { return ''; }
    };
    const started = Date.now();
    const graceMs = Math.max(Number(opts.timeoutMs) + 8000, 8000);
    let statusText = '';
    if (typeof setTimeout === 'function') {
        while (true) {
            statusText = readMaybe(statusFile);
            if (statusText) break;
            if (Date.now() - started > graceMs) break;
            await new Promise((res) => setTimeout(res, 300));
        }
    } else {
        /* Proses tanpa timer (mis. selftest CLI tanpa mochiglobals): spin
           singkat. Child tetap berjalan (proses OS terpisah) dan watchdog
           tetap membunuhnya pada timeout; hanya pengambilan hasil yang
           pollingnya pakai busy-wait, karena tidak ada event loop. */
        while (true) {
            statusText = readMaybe(statusFile);
            if (statusText) break;
            if (Date.now() - started > graceMs) break;
            const t = Date.now();
            while (Date.now() - t < 100) { /* spin */ }
        }
    }
    const outText = readMaybe(outFile);

    /* Semua file kerja dibuang — kalau tidak, work/ menumpuk ribuan
       out-*.txt selamanya (sudah terukur: >100 file per beberapa run). */
    for (const f of [payloadFile, srcFile, statusFile, outFile, outFile + '.err']) {
        try { if (typeof fsHost.existsSync !== 'function' || fsHost.existsSync(f)) fsHost.unlinkSync(f); } catch (e) { /* biarkan */ }
    }

    let watchdog = { ok: true, timedOut: false, pid: 0, exitCode: 0 };
    try { if (statusText.trim()) watchdog = Object.assign(watchdog, JSON.parse(statusText)); } catch (e) { /* biarkan */ }

    return interpret(outText, psStdout, watchdog);
}

/* ---------- interpretasi hasil ------------------------------------------ */

/**
 * Runner menulis baris-baris protokol:
 *   MS_OUT <satu baris>       -> output user (console.log / print)
 *   MS_RESULT <satu baris>    -> nilai akhir ekspresi
 *   MS_ERROR <satu baris>     -> error realm
 *   MS_NO_WATCHDOG            -> PowerShell tak tersedia (tanpa batas waktu)
 */
function interpret(fileText, psStdout, watchdog) {
    const wd = watchdog || { ok: true, timedOut: false };
    const killed = wd.timedOut === true;
    const lines = String(fileText || '').split('\n');
    const printed = [];
    let result = '';
    let error = '';
    let noWatchdog = false;
    let sawAny = false;

    for (const rawLine of lines) {
        const line = rawLine.replace(/\r$/, '');
        if (line.indexOf('MS_OUT ') === 0) {
            printed.push(line.slice(7));
            sawAny = true;
        } else if (line.indexOf('MS_RESULT ') === 0) {
            result = line.slice(10);
            sawAny = true;
        } else if (line.indexOf('MS_ERROR ') === 0) {
            error = line.slice(9);
            sawAny = true;
        } else if (line.indexOf('MS_NO_WATCHDOG') === 0) {
            noWatchdog = true;
            sawAny = true;
        }
    }

    const printedText = printed.join('\n');

    if (killed) {
        return {
            printed: printedText.slice(0, 4000),
            ok: false, result: '', killed: true,
            error: 'timeout: eksekusi dibunuh watchdog setelah ' + (wd.timeoutMs || '?') + ' ms'
        };
    }
    if (error) {
        return {
            printed: printedText.slice(0, 4000),
            ok: false, result: '', killed: false,
            error: (error + (noWatchdog ? ' [tanpa watchdog]' : '')).slice(0, 4000),
        };
    }
    if (!sawAny) {
        return {
            printed: (psStdout ? 'watchdog: ' + psStdout.split('\n')[0].slice(0, 200) : ''),
            ok: false, result: '', killed: false,
            error: 'tidak ada hasil dari runner (lihat SECURITY.md untuk batas yang diketahui)',
        };
    }
    return {
        printed: printedText.slice(0, 4000),
        ok: true,
        result: result.slice(0, 2000),
        error: (noWatchdog ? 'eksekusi jalan TANPA watchdog (PowerShell tak tersedia)' : ''),
        killed: false,
    };
}

export default { run, banner, helpText, policy, allowedPackages, MBJS, PACKAGE_ROOT, SANDBOX_DIR, DEFAULT_TIMEOUT_MS };