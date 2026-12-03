/* ms-prodtest.mjs — copy-and-run test for the mochisand_shell production path.
 *
 * Run (cwd MUST be E:/BerryBot, native-style paths):
 *   E:/bcf/mochiberry/build_manual/mbjs.exe -m ms-prodtest.mjs
 *
 * Expected (measured 2026-12-03):
 *   OK_FETCH    ok=true   printed contains status=200 (example.com — NEVER
 *                 translate.googleapis.com: Google rate-limits this host to 429,
 *                 and the local mock answers 501 for GET /v1/models)
 *   OK_PLAIN    ok=true   console output echoed
 *   NEG_MBJSSTD ok=false  "ditolak: specifier mbjs:* (punya akses OS — popen/writeFile/getenv)"
 *   NEG_FS      ok=false  "ditolak: sandbox memblokir import \"fs\" (akses OS/host)"
 *   NEG_EVAL    ok=false  "ditolak: sandbox memblokir eval()"
 *   NEG_LOOP    ok=false  killed=true, "timeout: eksekusi dibunuh watchdog"
 *   NEG_THROW   ok=false  ok=false, not killed
 */
import * as ms from 'E:/BerryBot/mochi_modules/mochisand_shell/script/index.js';

const cases = [
    ['OK_FETCH', "import fetch from 'node-fetch';\nconst r = await fetch('https://example.com/');\nconsole.log('status=' + r.status + ' body=' + r.text().slice(0, 40));"],
    ['OK_PLAIN', "console.log('halo sandbox');\nconsole.log('2+3=' + (2+3));"],
    ['NEG_MBJSSTD', "const s = await import('mbjs:std'); console.log(typeof s.popen);"],
    ['NEG_OBFUSCATED', "const s = ['mbjs','std'].join(':'); await import(s);"],
    ['NEG_FS', "import fs from 'fs'; fs.writeFileSync('E:/pwn.txt','x');"],
    ['NEG_EVAL', "console.log(eval('1+1'));"],
    ['NEG_PROCESS', "console.log(typeof process);"],
    ['NEG_LOOP', "for(;;){}"],
    ['NEG_THROW', "throw new Error('boom-boom');"],
];

/* Ekspektasi eksplisit per kasus: dua bentuk "menolak" adalah sah —
   gate statis menolak dengan error, DAN realm menolak dengan hasil aman
   (mis. `process` = undefined, yang dicetak sebagai "undefined"). */
const expect = {
    OK_FETCH: (r) => r.ok === true && /status=200/.test(r.printed),
    OK_PLAIN: (r) => r.ok === true && /halo sandbox/.test(r.printed),
    NEG_MBJSSTD: (r) => r.ok === false && /mbjs/.test(r.error),
    NEG_OBFUSCATED: (r) => r.ok === false && /dynamic import|specifier/.test(r.error),
    NEG_FS: (r) => r.ok === false && /"fs"/.test(r.error),
    NEG_EVAL: (r) => r.ok === false && /eval\(\)/.test(r.error),
    NEG_PROCESS: (r) => r.ok === true && /undefined/.test(r.printed),
    NEG_LOOP: (r) => r.ok === false && r.killed === true && /watchdog/.test(r.error),
    NEG_THROW: (r) => r.ok === false && r.killed !== true,
};

let bad = 0;
for (const [name, code] of cases) {
    const t0 = Date.now();
    const r = await ms.run(code, { mode: 'js', timeoutMs: name === 'NEG_LOOP' ? 8000 : 20000 });
    const dt = Date.now() - t0;
    const okk = expect[name](r);
    if (!okk) bad++;
    console.log('--- ' + (okk ? 'PASS' : 'FAIL') + ' ' + name + ' (' + dt + 'ms) ok=' + r.ok + ' killed=' + (r.killed === true));
    if (r.printed) console.log('    printed: ' + String(r.printed).replace(/\n/g, ' | ').slice(0, 200));
    if (r.result) console.log('    result : ' + String(r.result).slice(0, 160));
    if (r.error) console.log('    error  : ' + String(r.error).replace(/\n/g, ' | ').slice(0, 200));
}
console.log('\nprodtest: ' + (bad === 0 ? 'ALL ' + cases.length + ' AS EXPECTED' : bad + ' CASES OFF'));