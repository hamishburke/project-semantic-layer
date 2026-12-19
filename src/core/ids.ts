import { hashString } from "./hash";
import type { EntityId, RelationOrigin, RelationType } from "./model";

export function normalisePath(p: string): string {
  return p.replace(/\\/g, "/").replace(/^\.\//, "").replace(/\/+/g, "/").replace(/\/$/, "");
}

export function fileEntityId(sourceId: string, path: string): EntityId {
  return `${sourceId}:${normalisePath(path)}`;
}

export function symbolEntityId(sourceId: string, path: string, symbol: string): EntityId {
  return `${fileEntityId(sourceId, path)}#${symbol}`;
}

export function sourceEntityId(sourceId: string): EntityId {
  return `${sourceId}:`;
}

export function directoryEntityId(sourceId: string, dir: string): EntityId {
  return `${sourceId}:${normalisePath(dir)}/`;
}

export function moduleEntityId(spec: string): EntityId {
  return `module:${spec}`;
}

export function relationId(source: EntityId, type: RelationType, target: EntityId, origin: RelationOrigin): string {
  return hashString(`${source}|${type}|${target}|${origin}`);
}

/** Key used to match review decisions to suggestions regardless of origin or score. */
export function pairKey(a: EntityId, b: EntityId, type: RelationType): string {
  return `${a}|${type}|${b}`;
}

/** Split an entity id into its file part and symbol part. */
export function splitEntityId(id: EntityId): { file: EntityId; symbol?: string } {
  const hash = id.indexOf("#");
  if (hash < 0) return { file: id };
  return { file: id.slice(0, hash), symbol: id.slice(hash + 1) };
}

export function dirname(path: string): string {
  const i = path.lastIndexOf("/");
  return i < 0 ? "" : path.slice(0, i);
}

export function basename(path: string): string {
  const i = path.lastIndexOf("/");
  return i < 0 ? path : path.slice(i + 1);
}

export function stripExtension(name: string): string {
  const i = name.lastIndexOf(".");
  return i <= 0 ? name : name.slice(0, i);
}

export function joinPath(...parts: string[]): string {
  const out: string[] = [];
  for (const part of parts.join("/").split("/")) {
    if (!part || part === ".") continue;
    if (part === "..") out.pop();
    else out.push(part);
  }
  return out.join("/");
}
