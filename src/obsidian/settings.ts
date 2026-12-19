import type { SourceConfig } from "../core/connectors/types";
import { DEFAULT_EXCLUDES } from "../core/glob";
import type { UserGraphData } from "../core/index/store";
import type { EntityKind } from "../core/model";
import { DEFAULT_ID_PREFIX_KINDS } from "../core/parsers/classify";
import { DEFAULT_ID_PATTERN_SOURCES } from "../core/parsers/types";

export type ProviderKind = "none" | "lexical" | "ollama" | "openai";

export interface EmbeddingSettings {
  provider: ProviderKind;
  endpoint: string;
  model: string;
  apiKey: string;
  version: string;
  queryPrefix: string;
  documentPrefix: string;
  dimensions: number;
  /** Explicit consent for sending content to a non-loopback host. */
  remoteConsent: boolean;
  batchSize: number;
  maxPerRun: number;
  /** Embed changed entities automatically after indexing. */
  autoEmbed: boolean;
}

export interface PSLSettings {
  indexVault: boolean;
  vaultInclude: string[];
  vaultExclude: string[];
  repositories: SourceConfig[];
  globalExclude: string[];
  idPatterns: string[];
  idPrefixKinds: Record<string, EntityKind>;
  maxEntityChars: number;
  maxFiles: number;
  maxFileKb: number;
  autoIndex: boolean;
  debounceMs: number;
  rescanMinutes: number;
  embedding: EmbeddingSettings;
  suggestMinScore: number;
  suggestPerEntity: number;
  autoSuggest: boolean;
  externalEditorUrl: string;
  graphNodeBudget: number;
}

export interface PluginData {
  settings: PSLSettings;
  user: UserGraphData;
}

export const DEFAULT_SETTINGS: PSLSettings = {
  indexVault: true,
  vaultInclude: [],
  vaultExclude: [],
  repositories: [],
  globalExclude: [...DEFAULT_EXCLUDES],
  idPatterns: [...DEFAULT_ID_PATTERN_SOURCES],
  idPrefixKinds: { ...DEFAULT_ID_PREFIX_KINDS },
  maxEntityChars: 4000,
  maxFiles: 20000,
  maxFileKb: 512,
  autoIndex: true,
  debounceMs: 1500,
  rescanMinutes: 0,
  embedding: {
    provider: "lexical",
    endpoint: "http://127.0.0.1:11434",
    model: "nomic-embed-text",
    apiKey: "",
    version: "",
    queryPrefix: "",
    documentPrefix: "",
    dimensions: 0,
    remoteConsent: false,
    batchSize: 16,
    maxPerRun: 5000,
    autoEmbed: true,
  },
  suggestMinScore: 0.35,
  suggestPerEntity: 3,
  autoSuggest: true,
  externalEditorUrl: "vscode://file/{path}:{line}",
  graphNodeBudget: 300,
};

export function mergeSettings(saved: Partial<PSLSettings> | undefined): PSLSettings {
  const s = { ...DEFAULT_SETTINGS, ...(saved ?? {}) };
  s.embedding = { ...DEFAULT_SETTINGS.embedding, ...(saved?.embedding ?? {}) };
  s.repositories = (saved?.repositories ?? []).map((r) => ({ ...r, include: r.include ?? [], exclude: r.exclude ?? [] }));
  return s;
}

/** Suggested similarity thresholds; scores from different models are not comparable. */
export function defaultThreshold(provider: ProviderKind): number {
  return provider === "lexical" ? 0.35 : 0.55;
}

export function slugify(name: string): string {
  return name.toLowerCase().replace(/[^a-z0-9]+/g, "-").replace(/^-|-$/g, "").slice(0, 40) || "repo";
}
