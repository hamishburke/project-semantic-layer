import { Notice, TFile, type App } from "obsidian";
import type { Entity } from "../core/model";
import type { Engine } from "./engine";

/**
 * Open an entity at its current location. Vault files open in Obsidian at the symbol's current line
 * (re-resolved from the file, not the possibly stale indexed line). Files in external repositories
 * open in the configured external editor URL, or the system default app.
 */
export async function openEntity(app: App, engine: Engine, e: Entity, editorUrlTemplate: string): Promise<void> {
  if (!e.path) {
    new Notice("This entity has no source file.");
    return;
  }
  const cfg = engine.sourceConfig(e.sourceId);
  const connector = engine.connectorFor(e.sourceId);
  let range = e.range;
  if (connector) {
    try {
      range = engine.currentRange(e, await connector.readFile(e.path)) ?? range;
    } catch {
      new Notice(`Could not read ${e.path}; it may have moved. Update the index.`);
    }
  }
  const line = range?.startLine ?? 1;
  if (cfg?.kind === "vault") {
    const file = app.vault.getAbstractFileByPath(e.path);
    if (!(file instanceof TFile)) {
      new Notice(`${e.path} is no longer in the vault.`);
      return;
    }
    const leaf = app.workspace.getLeaf(false);
    await leaf.openFile(file, { eState: { line: line - 1 }, active: true });
    return;
  }
  const abs = connector?.absolutePath(e.path);
  if (!abs) {
    new Notice("The source for this entity is not available on this device.");
    return;
  }
  if (editorUrlTemplate.trim()) {
    const url = editorUrlTemplate.replace("{path}", encodeURI(abs.replace(/\\/g, "/"))).replace("{line}", String(line)).replace("{column}", "1");
    window.open(url);
    return;
  }
  try {
    // eslint-disable-next-line @typescript-eslint/no-require-imports
    const electron = (window as unknown as { require: (m: string) => { shell: { openPath(p: string): Promise<string> } } }).require("electron");
    await electron.shell.openPath(abs);
  } catch {
    new Notice(`Open ${abs} in your editor (line ${line}).`);
  }
}

export function locationLabel(e: Entity): string {
  if (!e.path) return e.sourceId;
  const lines = e.range ? `:${e.range.startLine}${e.range.endLine !== e.range.startLine ? `-${e.range.endLine}` : ""}` : "";
  return `${e.sourceId}:${e.path}${lines}`;
}
