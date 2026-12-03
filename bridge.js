/*
 * mochisand_shell/bridge.js — jembatan kapabilitas antara host dan realm.
 *
 * Kenapa JEMBATA, bukan module loader: QuickJS realm dari mochisandbox
 * tidak punya module loader sama sekali (terukur: `await import(...)`
 * => SyntaxError "expecting ';'"). Jadi `import fetch from "node-fetch"`
 * tidak bisa jalan sebagai import sungguhan di dalam realm.
 *
 * Yang dilakukan: "import" di source user di-rewrite menjadi binding dari
 * global yang di-host-inject:
 *
 *     import fetch from "node-fetch";
 *  -> const fetch = __ms_fetch__;
 *
 * fetch itu adalah bridge ke host: host membaca request yang ditulis realm
 * ke global __ms_req__, menjalankan HTTP native (mochiws.dll.httpGet),
 * lalu menulis respons ke global __ms_res__ yang dibaca realm.
 *
 * STRATEGI PREFETCH (pendekatan yang terukur bekerja):
 *   `runAsync` bisa resolve promise (terukur: {"state":"fulfilled"}), tapi
 *   `await fetch(url)` akan menggantung jika host tidak menyiapkan respons
 *   lebih dulu. Jadi host melakukan:
 *     1. baca semua URL literal dari source user (extractFetchUrls)
 *     2. ambil setiap URL lewat mochiws.dll.httpGet (HTTP native, no shell)
 *     3. setGlobal __ms_res__ = { "<url>": {status, ok, body}, ... }
 *     4. runAsync(preambun + user code)
 *   Dengan begitu fetch() langsung mengembalikan objek respons, `await`
 *   langsung resolved, dan TIDAK ADA busy-wait di dalam realm.
 *
 * Konsekuensi jujur: URL dinamis (contenated / variable) TIDAK bisa
 * di-prefetch, jadi fetch-nya mengembalikan objek penanda "tidak
 * di-prefetch". Itu trade-off sadar untuk mempertahankan eksekusi
 * non-blocking di dalam realm. URL dinamis bisa ditambah lewat opsi
 * prefetchUrls ketika dipanggil dari runner.
 */

export const REQ_KEY = '__ms_req__';
export const RES_KEY = '__ms_res__';
export const LOG_KEY = '__ms_log__';
export const RESULT_KEY = '__ms_result__';
export const FETCH_KEY = '__ms_fetch__';
export const AWAIT_KEY = '__ms_await__';

/**
 * Rewrite import user -> binding global.
 *
 *   import fetch from "node-fetch";        -> const fetch = __ms_fetch__;
 *   import { x } from "node-fetch";         -> const { x } = __ms_fetch__;
 *   import * as nf from "node-fetch";       -> const nf = __ms_fetch__;
 *
 * Paket di luar allowlist TIDAK di-rewrite — policy gate sudah menolaknya
 * sebelum runner dipanggil (script/index.js memanggil policy.checkSource).
 */
export function rewriteImports(src, allowedPackages) {
    const allow = Array.isArray(allowedPackages) ? allowedPackages : ['node-fetch'];
    let out = String(src == null ? '' : src);
    const notes = [];

    // import defaultName from "pkg";
    out = out.replace(
        /(^|[^\w$.])import\s+([A-Za-z_$][\w$]*)\s+from\s*(['"])([^'"]+)\3\s*;?/g,
        (m, pre, name, q, spec) => {
            if (allow.indexOf(spec) < 0) return m;
            notes.push('import ' + name + ' from ' + spec + ' -> ' + FETCH_KEY);
            return pre + 'const ' + name + ' = ' + FETCH_KEY + ';';
        }
    );
    // import * as ns from "pkg";
    out = out.replace(
        /(^|[^\w$.])import\s+\*\s+as\s+([A-Za-z_$][\w$]*)\s+from\s*(['"])([^'"]+)\3\s*;?/g,
        (m, pre, name, q, spec) => {
            if (allow.indexOf(spec) < 0) return m;
            notes.push('import * as ' + name + ' from ' + spec + ' -> ' + FETCH_KEY);
            return pre + 'const ' + name + ' = ' + FETCH_KEY + ';';
        }
    );
    // import { a, b as c } from "pkg";
    out = out.replace(
        /(^|[^\w$.])import\s*\{([^}]*)\}\s*from\s*(['"])([^'"]+)\3\s*;?/g,
        (m, pre, names, q, spec) => {
            if (allow.indexOf(spec) < 0) return m;
            notes.push('import {' + names.trim() + '} from ' + spec + ' -> ' + FETCH_KEY);
            return pre + 'const {' + names + '} = ' + FETCH_KEY + ';';
        }
    );
/* export statements juga tidak bisa hidup di realm: realm mengeksekusi
       STRING, bukan module (terukur: `export default handler;` =>
       "SyntaxError: unsupported keyword: export"). Karena itu statement
       export diubah menjadi assignment biasa:

         export default <expr>;     -> globalThis.__ms_result__ = <expr>;
         export const x = ...;      -> const x = ...;      (keyword dibuang)
         export function f(){}      -> function f(){}
         export class C{}           -> class C{}
         export { a, b };           -> (dibuang; binding sudah lokal)
         export { a as default };   -> globalThis.__ms_result__ = a;

       __ms_result__ sengaja dipakai karena runner pula membacanya sebagai
       nilai akhir (MS_RESULT), jadi `export default handler;` membuat
       handler muncul sebagai hasil run. */
    out = out.replace(
        /(^|[\r\n;{}\s])export\s+default\s+/g,
        (m, pre) => {
            notes.push('export default -> ' + RESULT_KEY);
            return pre + 'globalThis.' + RESULT_KEY + ' = ';
        }
    );
    out = out.replace(
        /(^|[\r\n;{}\s])export\s*\{([^}]*)\}\s*(from\s*(['"])([^'"]+)\4\s*)?;?/g,
        (m, pre, names, _from, _q, _spec) => {
            const asDefault = /(\w+)\s+as\s+default\b/.exec(names);
            if (asDefault) {
                notes.push('export { ' + asDefault[1] + ' as default } -> ' + RESULT_KEY);
                return pre + 'globalThis.' + RESULT_KEY + ' = ' + asDefault[1] + ';';
            }
            notes.push('export { ... } -> dibuang (binding sudah lokal)');
            return pre;
        }
    );
    // export * from "pkg";  -> dibuang. Realm tak punya module loader, jadi
    // tak ada binding yang bisa di-re-export; kalau dibiarkan => "unsupported
    // keyword: export". Bentuk ini jarang dipakai di plugin WA.
    out = out.replace(
        /(^|[\r\n;{}\s])export\s*\*\s*from\s*(['"])([^'"]+)\2\s*;?/g,
        (m, pre) => {
            notes.push('export * from ... -> dibuang (realm tak punya module loader)');
            return pre;
        }
    );
    // export const/let/var/function/class/async -> buang keyword `export`
    out = out.replace(
        /(^|[\r\n;{}\s])export\s+(?=(const|let|var|function|class|async)\b)/g,
        (m, pre) => {
            notes.push('export <decl> -> <decl> (keyword dibuang)');
            return pre;
        }
    );

    // import "pkg";  (side-effect) -> dibuang, kapabilitasnya sudah global
    out = out.replace(
        /(^|[^\w$.])import\s*(['"])([^'"]+)\2\s*;?/g,
        (m, pre, q, spec) => {
            if (allow.indexOf(spec) < 0) return m;
            notes.push('import "' + spec + '" (side-effect) -> ' + FETCH_KEY);
            return pre;
        }
    );
    return { code: out, notes };
}

/**
 * Ambil URL literal dari panggilan fetch(...) di source user.
 * Dipakai host untuk prefetch sebelum realm di-run.
 */
export function extractFetchUrls(src) {
    const urls = [];
    const text = String(src == null ? '' : src);
    const re = /\bfetch\s*\(\s*(['"`])([^'"`]+)\1/g;
    let m;
    while ((m = re.exec(text)) !== null) {
        const u = m[2];
        if (u && /^https?:\/\//i.test(u)) urls.push(u);
    }
    return urls;
}

/**
 * Kode helper yang di-inject ke dalam realm sebelum user code.
 * Menyediakan: console.log, print, fetch (bridge ke host pre-fetched).
 */
export function realmPreamble() {
    return [
        '/* mochisand_shell runtime — injected, do not edit */',
        'globalThis.' + LOG_KEY + ' = [];',
        'globalThis.' + REQ_KEY + ' = null;',
        'globalThis.' + RES_KEY + ' = {};',
        'globalThis.' + RESULT_KEY + ' = null;',
        'globalThis.console = {',
        '  log: function () {',
        '    var parts = [];',
        '    for (var i = 0; i < arguments.length; i++) {',
        '      var v = arguments[i];',
        '      if (typeof v === "string") { parts.push(v); continue; }',
        '      try { parts.push(JSON.stringify(v)); } catch (e) { parts.push(String(v)); }',
        '    }',
        '    globalThis.' + LOG_KEY + '.push(parts.join(" "));',
        '  },',
        '  info: function () { globalThis.console.log.apply(null, arguments); },',
        '  warn: function () { globalThis.console.log.apply(null, arguments); },',
        '  error: function () { globalThis.console.log.apply(null, arguments); },',
        '  debug: function () { globalThis.console.log.apply(null, arguments); },',
        '};',
        'globalThis.print = function () { globalThis.console.log.apply(null, arguments); };',
        /* fetch: request dicatat di __ms_req__; respons dibaca dari __ms_res__
           (peta  URL -> {status, ok, body}) yang sudah diisi host. */
        'globalThis.' + FETCH_KEY + ' = function (url, opts) {',
        '  var u = String(url);',
        '  globalThis.' + REQ_KEY + ' = { url: u, method: String((opts || {}).method || "GET").toUpperCase() };',
        '  var map = globalThis.' + RES_KEY + ' || {};',
        '  var hit = map[u];',
        '  var miss = { status: 0, ok: false, headers: {}, body: "",',
        '    text: function () { return ""; },',
        '    json: function () { throw new Error("mochisand_shell: URL tidak di-prefetch host: " + u); },',
        '    toString: function () { return ""; } };',
        '  if (!hit) return miss;',
        '  var body = hit.body || "";',
        '  return {',
        '    status: hit.status || 0,',
        '    ok: !!hit.ok,',
        '    headers: hit.headers || {},',
        '    text: function () { return body; },',
        '    json: function () { return JSON.parse(body); },',
        '    toString: function () { return body; }',
        '  };',
        '};',
        /* `fetch` memang BOLEH di mochisand_shell (beda dari sandbox lama):
           versi shim sama tinggal dipasang sebagai global supaya user tak
           harus selalu menulis `import fetch from "node-fetch"`. */
        'globalThis.fetch = globalThis.' + FETCH_KEY + ';',
        /* __ms_await__: bantu await pada objek respons yang sudah siap. */
        'globalThis.' + AWAIT_KEY + ' = function (v) { return Promise.resolve(v); };',
    ].join('\n');
}

export default {
    rewriteImports, realmPreamble, extractFetchUrls,
    REQ_KEY, RES_KEY, LOG_KEY, RESULT_KEY, FETCH_KEY, AWAIT_KEY,
};