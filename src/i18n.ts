// UI language. English text is the key; ja.ts has the Japanese. Exports (CSV / JSON) and protocol terms stay English.
import { BACKEND, JA, SAME } from "./ja.ts";

export type Key = keyof typeof JA | (typeof SAME)[number];
export type Lang = "en" | "ja";
export const LANG_KEY = "wifisight.lang";

let lang: Lang = "en"; // also in Node, for the self-checks
export const isJa = () => lang === "ja";

const ja = (s: string): string | undefined => (JA as Record<string, string>)[s];

/** `key` in the UI language, with `{name}` filled in from `vars`. In HTML, the caller escapes the vars. */
export function tl(key: Key, vars: Record<string, string | number> = {}): string {
  const s = (isJa() && ja(key)) || english(key);
  return s.replace(/\{(\w+)\}/g, (all: string, k: string) => (k in vars ? String(vars[k]) : all));
}

/** Text from the backend (scan warnings, check results): Japanese where it is known, else as it came. */
export function tlBackend(text: string): string {
  if (isJa()) for (const [re, to] of BACKEND) if (re.test(text)) return text.replace(re, to);
  return text;
}

// ───────── index.html ─────────

const ATTRS = ["title", "placeholder", "aria-label"];
/** The English of a key: what CSV has. */
export const english = (key: string) => key.replace(/\|\w+$/, "");
const squash = (s: string) => s.replace(/\s+/g, " ").trim();

/** Every text and attribute in index.html, with its English original. */
let page: { set(s: string): void; en: string }[] | undefined;

function readPage(): NonNullable<typeof page> {
  const out: NonNullable<typeof page> = [];
  const walk = document.createTreeWalker(document.body, NodeFilter.SHOW_TEXT | NodeFilter.SHOW_ELEMENT);
  while (walk.nextNode()) {
    const n = walk.currentNode;
    if (n instanceof Element) for (const a of ATTRS) if (n.hasAttribute(a)) out.push({ en: n.getAttribute(a)!, set: (s) => n.setAttribute(a, s) });
    if (n instanceof Text && squash(n.data)) out.push({ en: n.data, set: (s) => (n.data = s) });
  }
  return out;
}

// text that code puts into the page once, not on every render
const lives = new Map<HTMLElement, () => string>();

/** Set `el`'s text now, and again when the language changes. Or put back nodes it had in index.html. */
export function setLive(el: HTMLElement, text: (() => string) | Node[]) {
  if (Array.isArray(text)) {
    lives.delete(el);
    return el.replaceChildren(...text);
  }
  lives.set(el, text);
  el.textContent = text();
}

/** `pick`: "en", "ja" or "" = follow the OS. */
export function setLang(pick: string) {
  page ??= readPage();
  lang = pick === "en" || pick === "ja" ? pick : navigator.language.startsWith("ja") ? "ja" : "en";
  document.documentElement.lang = lang;
  for (const { en, set } of page) {
    const to = isJa() ? ja(squash(en)) : undefined;
    set(to == null ? en : en.replace(/^(\s*)[^]*?(\s*)$/, (_, a, b) => a + to + b));
  }
  for (const [el, text] of lives) {
    if (el.isConnected) el.textContent = text();
    else lives.delete(el);
  }
}

/** Without a page. */
export const setLangForCheck = (l: Lang) => void (lang = l);
