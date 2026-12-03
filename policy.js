/*
 * mochisand_shell/policy.js — aturan main "Playground Aman" (mochisand_shell).
 *
 * Prinsip: import itu sendiri TIDAK dilarang secara semantik — user boleh
 * `import fetch from "node-fetch"`. Yang dibatasi adalah APA yang boleh
 * di-import, dan itu ditegakkan di DUA lapis yang independen:
 *
 *  LAPIS 1 — gerbang statis di host (policy.js ini).
 *    Menolak sebelum kode dieksekusi: mbjs:*, fs/os/process/child_process,
 *    module mochi* host, path absolut/relatif, require/eval/Function/WASM.
 *
 *  LAPIS 2 — runtime terpisah (script/index.js + mochisandbox realm).
 *    User code dieksekusi di QuickJS runtime+context TERPISAH (native
 *    mochisandbox.dll), bukan di process host. Terukur di dalam realm:
 *      - hanya global bawaan `performance` (+ yang kita setGlobal-kan)
 *      - process / fetch / console / require = undefined
 *      - eval / new Function = "dynamic code disabled" (strict:true)
 *      - import(...) expression = SyntaxError (tak ada module loader di realm)
 *      - loop tak berujung = dibunuh watchdog proses host
 *    Jadi user TIDAK bisa menyentuh host walau lolos gerbang statis.
 *    Catatan jujur: kapabilitas host (fetch, node-fetch) disuntikkan lewat
 *    polling global (lihat script/index.js Bridge), BUKAN module loader.
 *
 * Yang BOLEH: import dari allowlist (node-fetch), fetch() HTTP native,
 * JSON/Math/Date/RegExp, async/await, Promise.
 */

/** Paket yang boleh di-import user (pure-JS, Dipasang di sandbox/node_modules). */
export const ALLOWED_PACKAGES = ['node-fetch'];

/** Specifier yang selalu ditolak, apa pun bentuknya. */
const DENY_SPECIFIERS = [
    // built-in engine: satu-satunya jalan native ke OS dari realm host
    'mbjs:std', 'mbjs:os', 'mbjs:bjson', 'mbjs:net', 'mbjs:fs', 'mbjs:process',
    'mbjs:mochios', 'mbjs:mochiurl', 'mbjs:mochievents', 'mbjs:mochipath',
    'mbjs:mochiutil', 'mbjs:mochibuffer', 'mbjs:mochistream', 'mbjs:mochiasync_hooks',
    // host OS
    'fs', 'node:fs', 'fs/promises', 'os', 'node:os', 'process', 'node:process',
    'child_process', 'node:child_process', 'worker_threads', 'node:worker_threads',
    'cluster', 'node:cluster', 'v8', 'node:v8', 'inspector', 'node:inspector',
    'net', 'node:net', 'tls', 'node:tls', 'dgram', 'node:dgram',
    'http', 'node:http', 'https', 'node:https', 'dns', 'node:dns',
    'module', 'vm', 'repl', 'readline', 'zlib', 'stream',
    // MochiBerry host modules: semuanya bisa menyentuh host
    'mochinode', 'mochifs', 'mochios', 'mochiprocess', 'mochidbg', 'mochisandbox',
    'mochifetch', 'mochihttp', 'mochihttps', 'mochiws', 'mochitsocket', 'mochinetc',
    'mochicrypto', 'mochimodule', 'mochiglobals', 'mochiasync_hooks', 'mochistream',
    'mochibuf', 'mochibuffer', 'mochifile', 'mochitime', 'mochitimers', 'mochiworker_threads',
    'dynalib', 'require',
];

/** Nama global yang harusnya tidak ada; dicek post-run sebagai alarm. */
export const FORBIDDEN_GLOBALS = ['process', 'globalThis.process', 'Deno', 'Bun', 'require', 'module'];

/**
 * Parse semua import/export-from di source, ambil specifier-nya.
 * Regex sengaja kasar: cukup untuk policy gate, bukan parser penuh.
 */
export function extractSpecifiers(src) {
    const out = [];
    const text = String(src == null ? '' : src);
    const re = /(?:^|[^\w$.])(?:import|export)\s+(?:[\s\S]*?\s+from\s+)?['"]([^'"]+)['"]/g;
    let m;
    while ((m = re.exec(text)) !== null) out.push(m[1]);
    // import('x') dynamic
    const re2 = /\bimport\s*\(\s*['"]([^'"]+)['"]\s*\)/g;
    while ((m = re2.exec(text)) !== null) out.push(m[1]);
    // require('x')
    const re3 = /\brequire\s*\(\s*['"]([^'"]+)['"]\s*\)/g;
    while ((m = re3.exec(text)) !== null) out.push(m[1]);
    return out;
}

/** Specifier boleh? Return {ok, reason}.
 *  @param allowed daftar paket yang boleh (opsional; default ALLOWED_PACKAGES).
 *  Jujur: SEMUA paket yang lolos tetap dilayani oleh shim fetch yang sama
 *  (realm tak punya module loader) — allowlist mengatur apa yang boleh
 *  disebut, bukan memuat kode paket sungguhan. */
export function checkSpecifier(spec, allowed) {
    const s = String(spec == null ? '' : spec).trim();
    if (!s) return { ok: false, reason: 'specifier kosong' };
    // 1. built-in engine
    if (/^mbjs:/i.test(s)) {
        return { ok: false, reason: 'ditolak: specifier mbjs:* (punya akses OS — popen/writeFile/getenv)' };
    }
    // 2. path absolut / relatif / URL — bypass klasikal
    if (/^[a-zA-Z]:[\\/]/.test(s) || s.startsWith('/') || s.startsWith('\\') || s.startsWith('.')) {
        return { ok: false, reason: 'ditolak: import path absolut/relatif (' + s + ') — hanya nama paket yang boleh' };
    }
    if (/^(file|https?|data|node):/i.test(s)) {
        return { ok: false, reason: 'ditolak: protocol import non-paket (' + s + ')' };
    }
    // 3. daftar tolak
    const base = s.split('/')[0].toLowerCase();
    if (DENY_SPECIFIERS.indexOf(base) >= 0 || DENY_SPECIFIERS.indexOf(s.toLowerCase()) >= 0) {
        return { ok: false, reason: 'ditolak: sandbox memblokir import "' + s + '" (akses OS/host)' };
    }
    // 4. harus ada di allowlist
    const allow = Array.isArray(allowed) && allowed.length ? allowed : ALLOWED_PACKAGES;
    if (allow.indexOf(s) < 0 && allow.indexOf(base) < 0) {
        return { ok: false, reason: 'ditolak: paket "' + s + '" tidak ada di allowlist sandbox (boleh: ' + allow.join(', ') + ')' };
    }
    return { ok: true, reason: '' };
}

/**
 * Gate penuh atas source user.
 * @param src source user
 * @param allowed daftar paket yang boleh (opsional; default ALLOWED_PACKAGES)
 * @returns {{ok:boolean, reason:string, specifiers:string[]}}
 */
export function checkSource(src, allowed) {
    const text = String(src == null ? '' : src);

    // require / eval / new Function / wasm — bypass analysis statis
    if (/\brequire\s*\(/.test(text)) {
        return { ok: false, reason: 'ditolak: sandbox memblokir require()', specifiers: [] };
    }
    if (/\beval\s*\(/.test(text)) {
        return { ok: false, reason: 'ditolak: sandbox memblokir eval()', specifiers: [] };
    }
    if (/\bnew\s+Function\s*\(/.test(text)) {
        return { ok: false, reason: 'ditolak: sandbox memblokir new Function()', specifiers: [] };
    }
    if (/\bWebAssembly\b/.test(text)) {
        return { ok: false, reason: 'ditolak: sandbox memblokir WebAssembly', specifiers: [] };
    }
    // akses internal host/prelude
    if (/__mochisand|__MOCHISAND|__mochiPump|globalThis\.__/.test(text)) {
        return { ok: false, reason: 'ditolak: sandbox memblokir akses internal (__mochisand/__MOCHISAND)', specifiers: [] };
    }
    // dynamic import dengan specifier variable (import(someVar)) — tak bisa diaudit statis
    if (/\bimport\s*\(\s*(?!['"])/.test(text)) {
        return { ok: false, reason: 'ditolak: sandbox memblokir dynamic import dengan specifier dinamis', specifiers: [] };
    }

    const specs = extractSpecifiers(text);
    for (const spec of specs) {
        const r = checkSpecifier(spec, allowed);
        if (!r.ok) return { ok: false, reason: r.reason, specifiers: specs };
    }
    return { ok: true, reason: '', specifiers: specs };
}

/** Deskripsi policy untuk banner/help. */
export function policySummary() {
    return {
        allow: ['import ' + ALLOWED_PACKAGES.join(', '), 'fetch() HTTP native (tanpa shell)'],
        deny: [
            'mbjs:* (std/os/bjson) — popen/writeFile/getenv',
            'fs/os/process/child_process/node:*',
            'semua module mochi* host',
            'path absolut/relatif',
            'require/eval/Function/WebAssembly',
            'runtime: process/fetch/console tak ada di dalam realm',
        ],
        layers: [
            'LAPIS 1 gate statis (host, policy.js checkSource)',
            'LAPIS 2 proses anak + watchdog PowerShell (cwd terkunci, Kill per-PID)',
            'LAPIS 3 realm mochisandbox (QuickJS runtime+context terpisah)',
        ],
    };
}

export default { ALLOWED_PACKAGES, checkSource, checkSpecifier, extractSpecifiers, policySummary };
