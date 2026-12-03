/*
 * mochisand_shell/sandbox/runner.mjs — runner di proses TERPISAH.
 *
 * Dijalankan oleh watchdog (watch.ps1) sebagai:
 *   mbjs.exe -m runner.mjs   (cwd = sandbox/)
 *
 * Tugasnya:
 *   1. Baca payload file (path yang diberikan PowerShell via -Payload).
 *   2. Muat mochisandbox.dll, buat realm strict:true.
 *   3. Prefetch HTTP lewat handler yang disuplai prelude pembantu
 *      (mochiws native, BUKAN std.urlGet: std.urlGet membangun command
 *      shell "curl -s -i -- <url>" sehingga URL & /> = command injection).
 *   4. Rewrite import user -> binding global (bridge.js rewriteImports).
 *   5. runAsync(preamble + user code) di realm.
 *   6. Cetak protokol MS_* yang dibaca host.
 *
 * CATATAN PEMILIHAN (terukur):
 *   - realm mochisandbox tak punya module loader: `await import(...)` =
 *     SyntaxError. Jadi import HARUS di-rewrite, bukan dijalankan.
 *   - realm tak punya event loop: `await fetch(url)` menggantung karena host
 *     tak bisa mengisi respons saat runAsync sedang blocking. Karena itu
 *     host melakukan prefetch URL literal LALU menjalankan user code, jadi
 *     fetch hanya membaca peta yang sudah diisi.
 *   - loop tak berujung di realm = dibunuh watchdog (proses host ini).
 *
 * Protokol keluaran (satu baris setiap item):
 *   MS_OUT <text>    output console.log/print user
 *   MS_RESULT <text> nilai akhir ekspresi terakhir
 *   MS_ERROR <text>  exception di realm
 *   MS_KILLED        watchdog membunuh proses (timeout)
 */
import * as paths from '../paths.js';
import { rewriteImports, realmPreamble, extractFetchUrls } from '../bridge.js';
import { ALLOWED_PACKAGES, checkSource } from '../policy.js';

/* mochifs/mochinode di-load lazy lewat path dari paths.js (portabel). */
let _mochifs = null;
async function getMochifs() {
    if (!_mochifs) _mochifs = await import(paths.MOCHIFS_FILE);
    return _mochifs;
}
let _mochinode = null;
async function getMochinode() {
    if (!_mochinode) _mochinode = await import(paths.MOCHINODE_FILE);
    return _mochinode;
}

/* TypeScript (prefix `mst>>`): realm QuickJS tidak mengerti syntax type.
   mbjs sendiri hanya menghapus type saat mem-parse FILE (mbjs-cli.c),
   sedangkan kita mengeksekusi source sebagai STRING di dalam realm — jadi
   flag `--superset=typescript` tidak menolong. Karena itu pembersih type
   asli mbjs (mbts_strip.c, byte-offset preserving) dipanggil sebagai helper
   native lewat std.popen — BUKAN shell/curl, hanya satu exe + satu path. */
const TS_STRIP_EXE = paths.TS_STRIP_EXE;

/* scriptArgs berisi argumen setelah `-m runner.mjs`: -Payload <file>. */
function scriptArg(name) {
    const argv = (typeof scriptArgs !== 'undefined' && scriptArgs && scriptArgs.length) ? scriptArgs : [];
    for (let i = 0; i < argv.length; i++) {
        if (argv[i] === name && i + 1 < argv.length) return argv[i + 1];
    }
    return null;
}

function out(s) { console.log(s); }

/**
 * nil dari realm datang JSON-encoded. Parse sekali; kalau hasilnya masih
 * string yang terlihat seperti JSON, parse lagi. Fallback ke nilai default.
 */
function parseMaybeTwice(raw, fallback) {
    let v = raw;
    for (let i = 0; i < 2; i++) {
        if (typeof v !== 'string') break;
        const t = v.trim();
        if (!/^([\[{"]|null|true|false|-?\d)/.test(t)) break;
        try { v = JSON.parse(t); } catch (e) { break; }
    }
    return v === undefined ? fallback : v;
}

function enc(s) {
    /* Satu baris: hilangkan CR/LF supaya protokol MS_* tak pecah. */
    return String(s).replace(/\r?\n/g, ' ').replace(/\r/g, '');
}

/* TextDecoder bukan global di runner (terukur). Dekode UTF-8 manual. */
function utf8Decode(bytes) {
    let s = '';
    for (let i = 0; i < bytes.length; i++) {
        const b = bytes[i];
        if (b < 0x80) { s += String.fromCharCode(b); continue; }
        let cp = 0, extra = 0;
        if ((b & 0xe0) === 0xc0) { cp = b & 0x1f; extra = 1; }
        else if ((b & 0xf0) === 0xe0) { cp = b & 0x0f; extra = 2; }
        else if ((b & 0xf8) === 0xf0) { cp = b & 0x07; extra = 3; }
        else { s += String.fromCharCode(0xFFFD); continue; }
        for (let k = 0; k < extra; k++) {
            if (i + 1 >= bytes.length) break;
            cp = (cp << 6) | (bytes[++i] & 0x3f);
        }
        s += String.fromCodePoint(cp);
    }
    return s;
}

/* Jalankan satu exe dengan satu argumen path, kumpulkan stdout sebagai
   string UTF-8. Tidak ada shell: hanya CreateProcess via std.popen. */
async function popenCapture(cmd) {
    const std = await import('mbjs:std');
    const f = std.popen(cmd, 'r');
    if (!f) return { ok: false, out: '', err: 'popen gagal' };
    const buf = new ArrayBuffer(256 * 1024);
    const parts = [];
    let n = 0;
    while ((n = f.read(buf, 0, buf.byteLength)) > 0) {
        parts.push(new Uint8Array(buf.slice(0, n)));
    }
    f.close();
    let total = 0;
    for (const p of parts) total += p.length;
    const all = new Uint8Array(total);
    let off = 0;
    for (const p of parts) { all.set(p, off); off += p.length; }
    return { ok: true, out: utf8Decode(all), err: '' };
}

/* Hapus syntax TypeScript memakai mbts_strip.exe (eraser asli mbjs).
   Output byte-offset preserving; kalau gagal, lempar dengan alasan jelas
   daripada diam-diam menjalankan source TS yang rusak di realm. */
async function stripTypeScript(source, tag) {
    const mf = await getMochifs();
    const tsFile = paths.WORK_DIR + '/src-' + tag + '.ts';
    mf.writeFileSync(tsFile, source, 'utf8');
    let r;
    try {
        r = await popenCapture('"' + TS_STRIP_EXE + '" ' + tsFile);
    } catch (e) {
        try { mf.unlinkSync(tsFile); } catch (e2) { /* biarkan */ }
        throw new Error('mbts_strip tidak bisa dijalankan: ' + enc(String(e && e.message || e)));
    }
    try { mf.unlinkSync(tsFile); } catch (e) { /* biarkan */ }
    if (!r.ok || !r.out || r.out.indexOf('STRIP_FAILED') >= 0) {
        throw new Error('mbts_strip gagal memproses TypeScript (STRIP_FAILED)');
    }
    return r.out;
}

/* ---------- HTTP native (mochiws.dll) — tanpa shell ---------------------- */
async function nativeGet(url) {
    const { loadNative } = await getMochinode();
    const native = await loadNative('mochiws.dll', paths.MOCHI_MODULES);
    const raw = String(native.httpGet(String(url)));
    const statusKey = '"status":';
    const at = raw.indexOf(statusKey);
    const status = at >= 0 ? Number(raw.slice(at + statusKey.length, raw.indexOf(',', at))) : 0;
    const ok = raw.indexOf('"ok":true') >= 0;
    const bodyKey = '"bodyHex":"';
    const bAt = raw.indexOf(bodyKey);
    const bodyHex = bAt >= 0 ? raw.slice(bAt + bodyKey.length, raw.indexOf('"', bAt + bodyKey.length)) : '';
    /* hex -> string (UTF-8 hand-decoded, realm tak punya TextDecoder). */
    let body = '';
    for (let i = 0; i + 1 < bodyHex.length; i += 2) {
        const b = parseInt(bodyHex.slice(i, i + 2), 16) || 0;
        body += String.fromCharCode(b);
    }
    return { status, ok: ok && status >= 200 && status < 300, body, raw };
}

async function main() {
    const payloadFile = scriptArg('-Payload');
    if (!payloadFile) {
        out('MS_ERROR payload tidak diberikan (argumen -Payload)');
        return;
    }
    let payload;
    try {
        /* mochifs.readFile mengembalikan Promise (terukur). */
        const mf = await getMochifs();
        const payloadRaw = await mf.readFile(payloadFile);
        payload = JSON.parse(String(payloadRaw));
    } catch (e) {
        out('MS_ERROR gagal baca payload: ' + enc(e && e.message || e));
        return;
    }
    const sourceFile = payload.sourceFile;
    const timeoutMs = Number(payload.timeoutMs) || 25000;

    let source;
    try {
        const mf = await getMochifs();
        source = String(await mf.readFile(sourceFile));
    } catch (e) {
        out('MS_ERROR gagal baca source: ' + enc(e && e.message || e));
        return;
    }

    /* LAPIS 1 di host sudah jalan; diulang di proses anak (defensive:
           jangan percaya host saja). Gate memakai source ASLI — karena di situlah
           specifier tulisan user letaknya. Allowlist ikut dari host supaya
           gate anak dan anak-anak rewrite konsisten dengan gate host. */
        const allowed = (Array.isArray(payload.allowedPackages) && payload.allowedPackages.length)
            ? payload.allowedPackages : ALLOWED_PACKAGES;
        const gate0 = checkSource(source, allowed);
        if (!gate0.ok) {
            out('MS_ERROR ' + enc(gate0.reason));
            return;
        }

        /* TypeScript: hapus syntax type SEBELUM masuk realm (realm QuickJS tak
           paham type, dan source dieksekusi sebagai string jadi flag
           --superset=typescript tidak berlaku). Gate diulang atas hasil strip
           supaya pembersihan type tidak bisa membocorkan specifier baru. */
        if (payload.mode === 'ts') {
            try {
                source = await stripTypeScript(source, payload.tag || 'x');
            } catch (e) {
                out('MS_ERROR ' + enc(String(e && e.message || e)));
                return;
            }
            const gate1 = checkSource(source, allowed);
            if (!gate1.ok) {
                out('MS_ERROR ' + enc(gate1.reason));
                return;
            }
        }

    /* ---------- buat realm + fetch native ------------------------------- */
    const { loadNative } = await getMochinode();
    const sbxNative = await loadNative('mochisandbox.dll', paths.MOCHI_MODULES);
    const realmId = sbxNative.create({ strict: true });
    if (!realmId) {
        out('MS_ERROR gagal buat realm mochisandbox');
        return;
    }

    /* Prefetch URL literal dari source user. */
    const urls = extractFetchUrls(source);
    const resMap = {};
    for (const u of urls) {
        try {
            const r = await nativeGet(u);
            resMap[u] = { status: r.status, ok: r.ok, body: r.body };
        } catch (e) {
            resMap[u] = { status: 0, ok: false, body: '' };
        }
    }

    /* Suntikkan peta respons: setGlobal HANYA menerima string JSON (terukur:
       setGlobal(id, '"__ms_res__", '"<json>"')). Yang masuk ke realm adalah
       string, jadi realm diubah menjadi objek di preambel. */
    const resJson = JSON.stringify(resMap);
    sbxNative.setGlobal(realmId, '"__ms_res_json__"', JSON.stringify(resJson));

    /* ---------- rewrite import + preamble ------------------------------- */
    const rewritten = rewriteImports(source, allowed);
    const preamble = realmPreamble();

    /* realmPreamble membaca __ms_res_json__ (string) lalu JSON.parse. Versi
       preambel di bridge.js memakai {}; di sini kita tambahkan baris konversi
       sebelum user code supaya peta respons benar-benar terbaca. */
    const convertLine = 'try { globalThis.__ms_res__ = JSON.parse(globalThis.__ms_res_json__ || "{}"); } catch (e) { globalThis.__ms_res__ = {}; }';

    /* runAsync evaluating source sebagai MODULE: top-level await didukung
       hanya kalau dibungkus fungsi async. Realm quickjs tak bisa parse
       `await` di top-level script, jadi user code dibungkus IIFE async dan
       hasilnya disimpan di global __ms_result__ / __ms_error__. */
    const wrapped = [
        preamble,
        convertLine,
        '(async function () {',
        '  try {',
        rewritten.code,
        '  } catch (e) {',
        '    globalThis.__ms_error__ = (e && e.stack) ? String(e.stack) : String(e);',
        '  }',
        '})();',
    ].join('\n');

    /* ---------- eksekusi di realm --------------------------------------- */
    let asyncRes;
    try {
        asyncRes = sbxNative.runAsync(realmId, wrapped);
    } catch (e) {
        out('MS_ERROR ' + enc(String(e && e.message || e)));
        sbxNative.free(realmId);
        return;
    }

    /* runAsync mengembalikan JSON: {state, value} | {state:'pending'} */
    let parsed = {};
    try { parsed = JSON.parse(String(asyncRes)); } catch (e) { parsed = {}; }

    /* Error dari dalam user code (di-set oleh wrapper di atas). */
    try {
        const errVal = String(sbxNative.run(realmId, 'typeof globalThis.__ms_error__ !== "undefined" && globalThis.__ms_error__ !== null ? String(globalThis.__ms_error__) : ""'));
        if (errVal && errVal !== '""') out('MS_ERROR ' + enc(errVal));
    } catch (e) { /* tak ada error, bukan masalah */ }

    if (parsed.state === 'rejected') {
        out('MS_ERROR ' + enc(String(parsed.value != null ? parsed.value : 'promise rejected')));
    }

    /* ---------- kumpulkan output realm ---------------------------------- */
    try {
        /* Terukur: run() mengembalikan JSON-encoded string (nilai string
           hasil di-quote lagi). Jadi hasil JSON.stringify dari realm perlu
           di-parse DUA kali untuk mendapat array-nya. */
        const logsRaw = String(sbxNative.run(realmId, 'JSON.stringify(globalThis.__ms_log__ || [])'));
        const logs = parseMaybeTwice(logsRaw, []);
        for (const line of logs) out('MS_OUT ' + enc(line));
    } catch (e) {
        out('MS_ERROR gagal ambil log realm: ' + enc(String(e && e.message || e)));
    }

    /* Nilai akhir: kalau realm menyebut nilai ekspresi terakhir ATAU kode user
       memakai `export default X` (bridge.js menulisnya ke __ms_result__).
       Fungsi tidak di-dump source-nya (bisa ribuan char) — cukup nama.
       Objek di-JSON-kan; kalau JSON gagal (sirkular), jatuh ke String(). */
    try {
        const valExpr = '(function(){ var v = globalThis.__ms_result__;'
            + ' if (typeof v === "undefined" || v === null) return "";'
            + ' if (typeof v === "function") return "[function " + (v.name || "anonymous") + "]";'
            + ' if (typeof v === "object") { try { return JSON.stringify(v); } catch (e) { return String(v); } }'
            + ' return String(v); })()';
        const val = String(sbxNative.run(realmId, valExpr));
        if (val && val !== '""' && val !== 'undefined') out('MS_RESULT ' + enc(val));
    } catch (e) { /* tak ada nilai akhir, bukan error */ }

    sbxNative.free(realmId);
}

try {
    await main();
} catch (e) {
    out('MS_ERROR runner: ' + enc(String(e && e.stack || e && e.message || e)));
}