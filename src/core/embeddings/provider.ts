import type { AbortSignalLike } from "../connectors/types";

export type EmbedPurpose = "query" | "document";

export interface ProviderInfo {
  /** e.g. "ollama", "openai-compatible", "lexical-hash". */
  providerId: string;
  model: string;
  /** Model revision when known (digest, version string). Part of the space key. */
  version: string;
  /** "semantic" = learned embedding model. "lexical" = token-overlap features; results are labelled lexical. */
  nature: "semantic" | "lexical";
  /** True when no data leaves the machine (built-in, or a loopback endpoint). */
  local: boolean;
  endpoint?: string;
}

export interface EmbeddingProvider {
  readonly info: ProviderInfo;
  /** Vector length; known after the first call for remote models. */
  dimensions: number | null;
  embed(texts: string[], purpose: EmbedPurpose, signal?: AbortSignalLike): Promise<Float32Array[]>;
  /** Cheap reachability check with a human-readable result. */
  check(): Promise<{ ok: boolean; message: string }>;
}

/**
 * Identifies a comparable embedding space. Vectors from different spaces are never compared,
 * even when their dimensions match.
 */
export function spaceKey(info: ProviderInfo, dimensions: number | null): string {
  return `${info.providerId}:${info.model}@${info.version || "unversioned"}/${dimensions ?? "?"}`;
}

export interface HttpRequest {
  url: string;
  method: "GET" | "POST";
  headers?: Record<string, string>;
  body?: string;
}

export interface HttpResponse {
  status: number;
  json: unknown;
  text: string;
}

/** Injected so the plugin can use Obsidian's `requestUrl` (no CORS issues) and the CLI can use fetch. */
export type HttpClient = (req: HttpRequest) => Promise<HttpResponse>;

export function l2normalize(v: Float32Array): Float32Array {
  let s = 0;
  for (let i = 0; i < v.length; i++) s += v[i] * v[i];
  const n = Math.sqrt(s) || 1;
  for (let i = 0; i < v.length; i++) v[i] /= n;
  return v;
}

export function isLoopbackUrl(url: string): boolean {
  try {
    const u = new URL(url);
    const h = u.hostname.replace(/^\[|\]$/g, "");
    return h === "localhost" || h === "::1" || /^127\.\d+\.\d+\.\d+$/.test(h);
  } catch {
    return false;
  }
}

export class ProviderError extends Error {
  constructor(message: string, readonly retryable = false) {
    super(message);
    this.name = "ProviderError";
  }
}
