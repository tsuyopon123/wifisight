// Run: node src/checks.check.ts
import assert from "node:assert/strict";
import { checkError, DEFAULT_TARGETS, fmtMs, makeTarget, medianMs, parseTargets, stats, summarize, type CheckSample } from "./checks.ts";

assert.deepEqual(parseTargets("  ping4   gateway \n\n# note\ndns a.jp A @1.1.1.1\nping4 gateway\n"), ["ping4 gateway", "dns a.jp A @1.1.1.1"]);
assert.equal(parseTargets(DEFAULT_TARGETS).length, 7);
assert.deepEqual(parseTargets(""), []); // all removed
assert.equal(parseTargets(Array.from({ length: 50 }, (_, i) => `ping 10.0.0.${i}`).join("\n")).length, 10);

const made = (...a: [string, string, string?, string?]) => makeTarget(a[0], a[1], a[2] ?? "A", a[3] ?? "");
assert.equal(made("ping6", " 2001:db8::1 ", "MX", ""), "ping6 2001:db8::1");
assert.equal(made("dns", "example.com", "AAAA"), "dns example.com AAAA");
assert.equal(made("dns", "example.com", "MX", " @gateway"), "dns example.com MX @gateway");
assert.equal(made("http", "example.com"), "http http://example.com/");
assert.equal(made("http", "HTTPS://example.com/a?b"), "http https://example.com/a?b");
for (const bad of ["", " ", "a b", "a\nb"]) for (const kind of ["ping4", "dns", "http"]) assert.throws(() => made(kind, bad));
assert.throws(() => made("dns", "a", "A", "1.1.1.1 x"));
assert.throws(() => made("http", "http://"));

assert.equal(medianMs([5, null, 1, 3]), 3);
assert.equal(medianMs([1, 2]), 1.5);
assert.equal(medianMs([10, 9, 100]), 10); // by value, not as text
assert.equal(medianMs([null]), null);
assert.deepEqual(summarize({ ok: true, ms: [4, null, 6, null, 5], detail: "" }), { ms: 5, loss: 0.4 });

const s = (t: number, ms: number | null, o: Partial<CheckSample> = {}): CheckSample => ({ t, ms, detail: "", scan: false, ...o });
const now = 100000;
assert.equal(stats([], now), null);
assert.equal(stats([s(1000, 5)], now), null); // too old
assert.equal(stats([s(now, null, { error: true })], now), null); // couldn't run: neither up nor down
// samples taken during scans only count when there is nothing else
const scans = [s(now, 200, { scan: true }), s(now, null, { scan: true })];
assert.deepEqual(stats([s(now, 5), s(now, 6), s(now, 7), ...scans], now), { ms: 6, loss: 0, scan: false });
assert.deepEqual(stats([s(now, 5), ...scans], now), { ms: 102.5, loss: 1 / 3, scan: true }); // one good one doesn't hide the rest
assert.deepEqual(stats([s(now, 5)], now), { ms: 5, loss: 0, scan: false });
assert.deepEqual(stats([s(now, 200, { scan: true }), s(now, null, { scan: true })], now), { ms: 200, loss: 0.5, scan: true });

assert.deepEqual([fmtMs(null), fmtMs(3.14), fmtMs(12.6)], ["–", "3.1 ms", "13 ms"]);
assert.equal(checkError(new Error("probe p:8737: HTTP 400: use “ping HOST”")), "use “ping HOST”");
assert.match(checkError("probe p:8737: HTTP 404: not found"), /Update/);
assert.equal(checkError("probe p unreachable: refused"), "probe p unreachable: refused");
console.log("checks ok");
