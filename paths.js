/*
 * mochisand_shell/paths.js — resolusi path host/native.
 *
 * Dulu semua path di-hardcode ke instalasi BerryBot ini (E:/BerryBot, dan
 * engine E:/bcf/mochiberry/build_manual/mbjs.exe). Supaya modul bisa dipakai
 * di host lain (dan hidup sebagai repo org), path sekarang:
 *
 *   - PACKAGE_ROOT diturunkan dari import.meta.url (TERUKUR: import.meta ADA
 *     di mbjs dan membawa path file modul) — tanpa hardcode lokasi.
 *   - host/native paths bisa dioverride lewat env (BERRY_ENGINE_BIN,
 *     BERRY_MS_NODE_MODULES, BERRY_MS_MOCHI_MODULES, BERRY_MS_POWERSHELL);
 *     kalau env kosong, default = instalasi BerryBot ini.
 *
 * Env dibaca lewat process.env (host) lalu std.getenv (C-level) sebagai
 * cadangan — di mbjs keduanya bisa berbeda (terukur: process.env tidak selalu
 * mewarisi env OS).
 */
import * as std from 'mbjs:std';

/* Backslash aman: literal '\\' di mbjs dibuang oleh engine (terukur), jadi
   path Windows dibangun per-karakter. */
const BS = String.fromCharCode(92);

/** Dir dari file modul ini, dari import.meta.url (terukur: url = path mentah
 *  tanpa prefix file://). */
function fileDir() {
    let url = '';
    try {
        url = (typeof import.meta !== 'undefined' && import.meta && import.meta.url)
            ? String(import.meta.url) : '';
    } catch (e) { url = ''; }
    if (!url) return '';
    return url.replace(/[\\/][^\\/]*$/, '');
}

function envVal(key, fallback) {
    let v = '';
    try {
        const p = globalThis.process && globalThis.process.env ? globalThis.process.env : {};
        v = String(p[key] || '');
    } catch (e) { v = ''; }
    if (!v) {
        try { v = String(std.getenv(key) || ''); } catch (e) { v = ''; }
    }
    return v || fallback;
}

export const PACKAGE_ROOT = fileDir();
export const SANDBOX_DIR = PACKAGE_ROOT + '/sandbox';
export const RUNNER_FILE = SANDBOX_DIR + '/runner.mjs';
export const WATCH_PS1 = PACKAGE_ROOT + '/watch.ps1';
export const TS_STRIP_EXE = PACKAGE_ROOT + '/bin/mbts_strip.exe';
export const BRIDGE_FILE = PACKAGE_ROOT + '/bridge.js';
export const POLICY_FILE = PACKAGE_ROOT + '/policy.js';
export const WORK_DIR = PACKAGE_ROOT + '/work';

export const MBJS = envVal('BERRY_ENGINE_BIN', 'E:/bcf/mochiberry/build_manual/mbjs.exe');
export const POWER_SHELL = envVal('BERRY_MS_POWERSHELL', 'C:/Windows/System32/WindowsPowerShell/v1.0/powershell.exe');
export const NODE_MODULES = envVal('BERRY_MS_NODE_MODULES', 'E:/BerryBot/node_modules');
export const MOCHI_MODULES = envVal('BERRY_MS_MOCHI_MODULES', 'E:/BerryBot/mochi_modules');
export const MOCHIFS_FILE = NODE_MODULES + '/mochifs/index.js';
export const MOCHINODE_FILE = NODE_MODULES + '/mochinode/index.js';
export const MOCHISANDBOX_DLL = MOCHI_MODULES + '/mochisandbox.dll';
export const MOCHIWS_DLL = MOCHI_MODULES + '/mochiws.dll';
