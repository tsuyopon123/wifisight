// Run: node src/i18n.check.ts
import assert from "node:assert/strict";
import { readdirSync, readFileSync } from "node:fs";
import { setLangForCheck, tl, tlBackend } from "./i18n.ts";
import { JA, SAME } from "./ja.ts";

const known = new Set<string>([...Object.keys(JA), ...SAME]);
const read = (f: string) => readFileSync(new URL(f, import.meta.url), "utf8");

// everything in index.html is translated. Not: keys, filter syntax, numbers, the language names
const html = read("../index.html").replace(/[^]*<body>|<script[^]*?<\/script>|<svg[^]*?<\/svg>|<(kbd|code)>[^]*?<\/\1>|<select id="sel-lang">[^]*?<\/select>/g, "<x>");
const text = (s: string) => s.replace(/&lt;/g, "<").replace(/&gt;/g, ">").replace(/&amp;/g, "&").replace(/\s+/g, " ").trim();
const page = new Set([...[...html.matchAll(/ (?:title|placeholder|aria-label)="([^"]*)"/g)].map((m) => m[1]), ...html.split(/<[^>]*>/)].map(text));
const words = [...page].filter((s) => /[a-z]{2}/i.test(s) && s !== "Language / 言語");
assert.ok(words.length > 150);
assert.deepEqual(words.filter((s) => !known.has(s)), []);

// nothing left over from texts that are gone
const code = readdirSync(new URL(".", import.meta.url)).filter((f) => /\.ts$/.test(f) && !/\.check\.ts$|^ja\.ts/.test(f)).map((f) => read(f)).join("\n");
assert.deepEqual([...known].filter((k) => !page.has(k) && !code.includes(JSON.stringify(k))), []);

// the same {placeholders} on both sides
const vars = (s: string) => (s.match(/\{\w+\}/g) ?? []).sort().join();
for (const [en, ja] of Object.entries(JA)) assert.equal(vars(ja), vars(en), en);

assert.equal(tl("{n} roams", { n: 2 }), "2 roams");
assert.equal(tl("Clear|channel"), "Clear");
setLangForCheck("ja");
assert.equal(tl("{n} roams", { n: 2 }), "ローミング 2 回");
assert.equal(tl("Clear|channel"), "空き");
assert.equal(tl("Undone: {what}", { what: "$& {n}" }), "元に戻しました: $& {n}"); // as typed by the user
assert.equal(tlBackend("WlanScan failed (5); showing cached results"), "スキャンに失敗しました（WlanScan: 5）。以前の結果を表示しています");
assert.equal(tlBackend("no answer from 10.0.0.1"), "10.0.0.1 から応答なし");
assert.equal(tlBackend("93.184.216.34"), "93.184.216.34");
