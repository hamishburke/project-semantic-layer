/* A small stand-in for the Obsidian API, enough to load the plugin, run commands and render views in jsdom.
   It is not a full emulation: it checks wiring, not pixels. */
import * as nodeFs from "fs";
import * as nodePath from "path";

type Ctor<T> = new (...args: never[]) => T;

// ---- DOM helpers Obsidian adds to HTMLElement -------------------------------------------------------
export function installDomHelpers(): void {
  const P = HTMLElement.prototype as unknown as Record<string, unknown>;
  type Opts = { cls?: string; text?: string; attr?: Record<string, string>; type?: string; value?: string; href?: string } | string;
  const make = function (this: HTMLElement, tag: string, o?: Opts) {
    const el = document.createElement(tag);
    if (typeof o === "string") el.className = o;
    else if (o) {
      if (o.cls) el.className = o.cls;
      if (o.text !== undefined) el.textContent = o.text;
      if (o.attr) for (const [k, v] of Object.entries(o.attr)) el.setAttribute(k, v);
      if (o.type) el.setAttribute("type", o.type);
      if (o.value !== undefined) (el as HTMLInputElement).value = o.value;
      if (o.href) el.setAttribute("href", o.href);
    }
    this.appendChild(el);
    return el;
  };
  P.createEl = make;
  P.createDiv = function (this: HTMLElement, o?: Opts) {
    return make.call(this, "div", o);
  };
  P.createSpan = function (this: HTMLElement, o?: Opts) {
    return make.call(this, "span", o);
  };
  P.empty = function (this: HTMLElement) {
    while (this.firstChild) this.removeChild(this.firstChild);
  };
  P.addClass = function (this: HTMLElement, ...c: string[]) {
    this.classList.add(...c);
  };
  P.removeClass = function (this: HTMLElement, ...c: string[]) {
    this.classList.remove(...c);
  };
  P.toggleClass = function (this: HTMLElement, c: string, on: boolean) {
    this.classList.toggle(c, on);
  };
  P.setText = function (this: HTMLElement, t: string) {
    this.textContent = t;
  };
  P.appendText = function (this: HTMLElement, t: string) {
    this.appendChild(document.createTextNode(t));
  };
  (globalThis as unknown as { activeDocument: Document; activeWindow: Window }).activeDocument = document;
  (globalThis as unknown as { activeWindow: Window }).activeWindow = window;
  // Cytoscape draws on canvas; jsdom has none. Give it a context whose methods do nothing.
  const ctx = new Proxy({}, { get: (_t, k) => (k === "measureText" ? () => ({ width: 10 }) : k === "getImageData" ? () => ({ data: [] }) : () => {}), set: () => true });
  (HTMLCanvasElement.prototype as unknown as { getContext: () => unknown }).getContext = () => ctx;
}

// ---- events -----------------------------------------------------------------------------------------
class Events {
  private handlers = new Map<string, Set<(...a: unknown[]) => void>>();
  on(name: string, cb: (...a: unknown[]) => void) {
    if (!this.handlers.has(name)) this.handlers.set(name, new Set());
    this.handlers.get(name)!.add(cb);
    return { name, cb };
  }
  offref(ref: { name: string; cb: (...a: unknown[]) => void }) {
    this.handlers.get(ref.name)?.delete(ref.cb);
  }
  trigger(name: string, ...args: unknown[]) {
    for (const cb of this.handlers.get(name) ?? []) cb(...args);
  }
}

export class TAbstractFile {
  constructor(public path: string) {}
  get name() {
    return this.path.split("/").pop()!;
  }
}
export class TFile extends TAbstractFile {
  stat: { mtime: number; size: number; ctime: number };
  constructor(path: string, public content: string, mtime = Date.now()) {
    super(path);
    this.stat = { mtime, size: content.length, ctime: mtime };
  }
  get extension() {
    return this.path.split(".").pop()!;
  }
}

class Adapter {
  files = new Map<string, string | ArrayBuffer>();
  constructor(private root: string) {}
  async exists(p: string) {
    return this.files.has(p) || [...this.files.keys()].some((k) => k.startsWith(p + "/"));
  }
  async read(p: string) {
    const v = this.files.get(p);
    if (typeof v !== "string") throw new Error(`ENOENT ${p}`);
    return v;
  }
  async write(p: string, d: string) {
    this.files.set(p, d);
  }
  async readBinary(p: string) {
    return this.files.get(p) as ArrayBuffer;
  }
  async writeBinary(p: string, d: ArrayBuffer) {
    this.files.set(p, d.slice(0));
  }
  async mkdir() {}
  async remove(p: string) {
    this.files.delete(p);
  }
  getFullPath(p: string) {
    return `${this.root}/${p}`;
  }
}

export class Vault extends Events {
  configDir = ".obsidian";
  adapter: Adapter;
  private files = new Map<string, TFile>();
  constructor(initial: Record<string, string>) {
    super();
    this.adapter = new Adapter("/vault");
    for (const [p, c] of Object.entries(initial)) this.files.set(p, new TFile(p, c, 1000));
  }
  getName() {
    return "Test vault";
  }
  getFiles() {
    return [...this.files.values()];
  }
  getAbstractFileByPath(p: string) {
    return this.files.get(p) ?? null;
  }
  async cachedRead(f: TFile) {
    return f.content;
  }
  modify(path: string, content: string) {
    const f = new TFile(path, content, Date.now() + 5000);
    this.files.set(path, f);
    this.trigger("modify", f);
  }
}

export class WorkspaceLeaf {
  view: ItemView | null = null;
  constructor(private ws: Workspace) {}
  async setViewState(s: { type: string }) {
    const factory = this.ws.factories.get(s.type)!;
    this.view = factory(this) as ItemView;
    this.ws.leaves.push(this);
    await this.view.onOpen();
  }
  async openFile(f: TFile, opts?: unknown) {
    this.ws.opened.push({ path: f.path, opts });
  }
}

export class Workspace extends Events {
  factories = new Map<string, (leaf: WorkspaceLeaf) => unknown>();
  leaves: WorkspaceLeaf[] = [];
  opened: { path: string; opts: unknown }[] = [];
  private ready: (() => void)[] = [];
  onLayoutReady(cb: () => void) {
    this.ready.push(cb);
  }
  async fireLayoutReady() {
    for (const cb of this.ready) await cb();
  }
  getLeavesOfType(t: string) {
    return this.leaves.filter((l) => l.view?.getViewType() === t);
  }
  getLeaf() {
    return new WorkspaceLeaf(this);
  }
  getRightLeaf() {
    return new WorkspaceLeaf(this);
  }
  async revealLeaf() {}
  getActiveViewOfType() {
    return null;
  }
  getActiveFile() {
    return null;
  }
}

export class App {
  workspace = new Workspace();
  vault: Vault;
  constructor(files: Record<string, string>) {
    this.vault = new Vault(files);
  }
}

export class Component {
  private cleanups: (() => void)[] = [];
  register(cb: () => void) {
    this.cleanups.push(cb);
  }
  registerEvent() {}
  registerDomEvent() {}
  registerInterval(n: number) {
    return n;
  }
  unload() {
    this.cleanups.forEach((c) => c());
  }
}

export class Plugin extends Component {
  commands: { id: string; name: string; callback?: () => unknown; checkCallback?: (c: boolean) => unknown; editorCheckCallback?: unknown }[] = [];
  settingTabs: PluginSettingTab[] = [];
  private stored: unknown = null;
  constructor(public app: App, public manifest: { id: string; dir: string; version: string }) {
    super();
  }
  async loadData() {
    return this.stored;
  }
  async saveData(d: unknown) {
    this.stored = JSON.parse(JSON.stringify(d));
  }
  addCommand(c: Plugin["commands"][number]) {
    this.commands.push(c);
  }
  registerView(type: string, f: (leaf: WorkspaceLeaf) => unknown) {
    this.app.workspace.factories.set(type, f);
  }
  addSettingTab(t: PluginSettingTab) {
    this.settingTabs.push(t);
  }
  addRibbonIcon() {
    return document.createElement("div");
  }
  addStatusBarItem() {
    return document.body.createDiv();
  }
}

export class ItemView extends Component {
  contentEl: HTMLElement;
  containerEl: HTMLElement;
  app: App;
  constructor(public leaf: WorkspaceLeaf) {
    super();
    this.containerEl = document.body.createDiv();
    this.contentEl = this.containerEl.createDiv();
    this.contentEl.style.width = "800px";
    this.contentEl.style.height = "600px";
    this.app = (leaf as unknown as { ws: Workspace }).ws ? currentApp! : currentApp!;
  }
  getViewType() {
    return "";
  }
  async onOpen() {}
  async onClose() {}
}

export let currentApp: App | null = null;
export function setCurrentApp(a: App) {
  currentApp = a;
}

export class Modal {
  contentEl = document.body.createDiv();
  modalEl = document.body.createDiv();
  titleEl = document.body.createDiv();
  constructor(public app: App) {}
  setTitle(t: string) {
    this.titleEl.textContent = t;
    return this;
  }
  open() {
    (this as unknown as { onOpen(): void }).onOpen();
  }
  close() {
    (this as unknown as { onClose?(): void }).onClose?.();
  }
}
export class SuggestModal<T> extends Modal {
  limit = 20;
  setPlaceholder() {}
  declare getSuggestions: (q: string) => T[] | Promise<T[]>;
  onOpen() {}
}

class Chain {
  constructor(public el: HTMLElement) {}
  [k: string]: unknown;
}
function chainable<T extends object>(target: T): T {
  return new Proxy(target, {
    get(t, k) {
      if (k in t) return (t as Record<string | symbol, unknown>)[k];
      return (...args: unknown[]) => {
        if (k === "onChange" || k === "onClick") (t as unknown as { handler: unknown }).handler = args[0];
        return chainable(t);
      };
    },
  });
}
export class Setting {
  settingEl: HTMLElement;
  constructor(container: HTMLElement) {
    this.settingEl = container.createDiv({ cls: "setting-item" });
  }
  setName(n: string) {
    this.settingEl.createDiv({ cls: "setting-item-name", text: n });
    return this;
  }
  setDesc(d: string) {
    this.settingEl.createDiv({ cls: "setting-item-description", text: d });
    return this;
  }
  setHeading() {
    return this;
  }
  private control(cb: (c: unknown) => unknown) {
    const input = this.settingEl.createEl("input");
    cb(chainable(Object.assign(new Chain(input), { inputEl: input, buttonEl: input })));
    return this;
  }
  addToggle(cb: (c: unknown) => unknown) {
    return this.control(cb);
  }
  addText(cb: (c: unknown) => unknown) {
    return this.control(cb);
  }
  addTextArea(cb: (c: unknown) => unknown) {
    return this.control(cb);
  }
  addDropdown(cb: (c: unknown) => unknown) {
    return this.control(cb);
  }
  addButton(cb: (c: unknown) => unknown) {
    return this.control(cb);
  }
  addExtraButton(cb: (c: unknown) => unknown) {
    return this.control(cb);
  }
  addSlider(cb: (c: unknown) => unknown) {
    return this.control(cb);
  }
}
export class PluginSettingTab {
  containerEl = document.body.createDiv();
  constructor(public app: App, public plugin: unknown) {}
}

export const notices: string[] = [];
export class Notice {
  constructor(msg: string) {
    notices.push(msg);
  }
}
export class Menu {
  items: string[] = [];
  addItem(cb: (i: unknown) => void) {
    const item = chainable({ setTitle: (t: string) => (this.items.push(t), item) } as Record<string, unknown>);
    cb(item);
    return this;
  }
  addSeparator() {
    return this;
  }
  showAtMouseEvent() {}
}
export class MarkdownView {}
export const Platform = { isDesktopApp: true, isMobile: false };
export function setIcon(el: HTMLElement, name: string) {
  el.setAttribute("data-icon", name);
}
export async function requestUrl(): Promise<never> {
  throw new Error("Network is not available in tests");
}

// Node modules for the desktop connector, reached through window.require in the plugin.
export function exposeNodeRequire(): void {
  (window as unknown as { require: (m: string) => unknown }).require = (m: string) => (m === "fs" ? nodeFs : m === "path" ? nodePath : null);
}

export type { Ctor };
