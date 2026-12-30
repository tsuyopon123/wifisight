import type { Submenu } from "@tauri-apps/api/menu";
import { isTauri } from "./api";
import { isJa, tl, type Key } from "./i18n";

/** One menu row; `checked` makes it a check item. "-" = separator. `accelerator`: menu bar only. */
export type MenuEntry = { text: string; action: () => void; checked?: boolean; accelerator?: string } | "-";

/** Menu at the pointer, or under a pull-down button: the OS's own in the app, HTML on the page a probe serves. */
export function popupMenu(items: MenuEntry[], at: HTMLElement | MouseEvent) {
  const r = at instanceof HTMLElement ? at.getBoundingClientRect() : null;
  const [x, y] = r ? [r.left, r.bottom + 4] : [(at as MouseEvent).clientX, (at as MouseEvent).clientY];
  if (isTauri) nativeMenu(items, x, y).catch(console.error);
  else htmlMenu(items, x, y, r ? (at as HTMLElement) : null);
}

/**
 * Each item is created on its own and kept: actions given inline to Menu.new() or insert() never fire,
 * because their handler goes away with a temporary item on the Rust side (Tauri 2.12).
 */
async function nativeItems(items: MenuEntry[]) {
  const { CheckMenuItem, MenuItem, PredefinedMenuItem } = await import("@tauri-apps/api/menu");
  return Promise.all(
    items.map((i) => (i === "-" ? PredefinedMenuItem.new({ item: "Separator" }) : i.checked == null ? MenuItem.new({ ...i }) : CheckMenuItem.new({ ...i }))),
  );
}

let shown: { close(): Promise<void> }[] = [];

async function nativeMenu(entries: MenuEntry[], x: number, y: number) {
  const [{ Menu }, { LogicalPosition }] = await Promise.all([import("@tauri-apps/api/menu"), import("@tauri-apps/api/dpi")]);
  const items = await nativeItems(entries);
  const menu = await Menu.new({ items });
  const old = shown;
  shown = [menu, ...items]; // freed on the next popup: the action still arrives after popup() returns
  await Promise.all(old.map((r) => r.close()));
  await menu.popup(new LogicalPosition(x, y));
}

let closeHtml: ((refocus?: boolean) => void) | undefined;
let anchor: HTMLElement | null = null;

function htmlMenu(items: MenuEntry[], x: number, y: number, from: HTMLElement | null) {
  const again = !!from && from === anchor; // second click on the button that opened it
  closeHtml?.();
  if (again) return;
  const back = document.activeElement as HTMLElement | null;
  const pop = document.createElement("div");
  pop.className = "menu-pop";
  pop.setAttribute("role", "menu");
  for (const i of items) {
    if (i === "-") {
      pop.append(document.createElement("hr"));
      continue;
    }
    const b = document.createElement("button");
    b.textContent = i.text;
    b.setAttribute("role", i.checked == null ? "menuitem" : "menuitemcheckbox");
    if (i.checked != null) b.setAttribute("aria-checked", String(i.checked));
    b.onclick = () => {
      closeHtml?.(true);
      i.action();
    };
    pop.append(b);
  }
  const outside = (e: Event) => {
    const t = e.target as Node;
    if (!pop.contains(t) && !from?.contains(t)) closeHtml?.();
  };
  closeHtml = (refocus = false) => {
    document.removeEventListener("pointerdown", outside, true);
    pop.remove();
    closeHtml = undefined;
    anchor = null;
    if (refocus) back?.focus();
  };
  anchor = from;
  document.addEventListener("pointerdown", outside, true);
  pop.onkeydown = (e) => {
    e.stopPropagation(); // arrows / Esc are for the menu, not the BSS table
    const all = [...pop.querySelectorAll("button")];
    const at = all.indexOf(document.activeElement as HTMLButtonElement);
    if (e.key === "Escape") closeHtml?.(true);
    else if (e.key === "ArrowDown") all[(at + 1) % all.length].focus();
    else if (e.key === "ArrowUp") all[(at - 1 + all.length) % all.length].focus();
    else return;
    e.preventDefault();
  };
  document.body.append(pop);
  pop.style.left = `${Math.max(8, Math.min(x, innerWidth - pop.offsetWidth - 8))}px`;
  pop.style.top = `${Math.max(8, Math.min(y, innerHeight - pop.offsetHeight - 8))}px`;
  pop.querySelector("button")?.focus();
}

/** Show / hide columns: one check item per column. */
export const columnItems = (cols: { key: string; label: Key }[], hidden: string[], toggle: (key: string) => void): MenuEntry[] =>
  cols.map((c) => ({ text: tl(c.label), checked: !hidden.includes(c.key), action: () => toggle(c.key) }));

/** Tauri's default items only come in English. */
async function translateMenu(items: { text(): Promise<string>; setText(s: string): Promise<void> }[]): Promise<void> {
  await Promise.all(
    items.map(async (i) => {
      const en = (await i.text()).replace(/&/g, "");
      const [, verb, app] = /^(About|Hide|Quit) (?!Others)(.+)$/.exec(en) ?? [];
      const to = verb ? MENU_APP[verb].replace("{app}", app) : MENU_JA[en];
      if (to) await i.setText(to);
      if ("items" in i) await translateMenu(await (i as unknown as Submenu).items() as Submenu[]);
    }),
  );
}
// Apple's own wording
const MENU_APP: Record<string, string> = { About: "{app}について", Hide: "{app}を非表示", Quit: "{app}を終了" };
const MENU_JA: Record<string, string> = {
  File: "ファイル", Edit: "編集", View: "表示", Window: "ウインドウ", Help: "ヘルプ", Services: "サービス",
  "Hide Others": "ほかを非表示", "Show All": "すべてを表示", "Close Window": "ウインドウを閉じる", "Close": "閉じる",
  Undo: "取り消す", Redo: "やり直す", Cut: "カット", Copy: "コピー", Paste: "ペースト", "Select All": "すべてを選択",
  "Enter Full Screen": "フルスクリーンにする", "Toggle Full Screen": "フルスクリーンにする", Fullscreen: "フルスクリーンにする",
  Minimize: "しまう", Maximize: "拡大／縮小", Zoom: "拡大／縮小",
};

/** macOS menu bar: Tauri's default one (About, Edit, Window, …) plus the app's own commands. */
export async function installMenuBar(run: Record<"settings" | "csv" | "json" | "clear" | "scanner" | "survey" | "checks" | "timeline", () => void>) {
  const { Menu } = await import("@tauri-apps/api/menu");
  const item = (text: Key, key: keyof typeof run, accelerator?: string): MenuEntry => ({
    text: tl(text),
    accelerator,
    // a page dialog is modal: leave what's behind it alone, like the keyboard shortcuts do
    action: () => void (document.querySelector("dialog[open]") || run[key]()),
  });
  const menu = await Menu.default();
  const subs = (await menu.items()) as Submenu[]; // macOS: only submenus at the top level
  const byName = new Map(await Promise.all(subs.map(async (m) => [await m.text(), m] as const)));
  // insert, not prepend: prepend adds a list one by one, which reverses it
  await subs[0].insert(await nativeItems(["-", item("Settings…", "settings", "CmdOrCtrl+,")]), 1); // the app menu, after About
  await byName
    .get("File")
    ?.insert(await nativeItems([item("Export Table as CSV…", "csv"), item("Export Session Log (JSON)…", "json"), "-", item("Clear Session…", "clear"), "-"]), 0);
  await byName.get("View")?.insert(await nativeItems([item("Scanner", "scanner", "CmdOrCtrl+1"), item("Survey", "survey", "CmdOrCtrl+2"), item("Checks", "checks", "CmdOrCtrl+3"), item("Timeline", "timeline", "CmdOrCtrl+4"), "-"]), 0);
  if (isJa()) await translateMenu(subs);
  await menu.setAsAppMenu();
}
