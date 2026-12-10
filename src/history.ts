import type ChineseHoverDictPlugin from "./main.ts";
import type { MatchResult } from "./dictionary.ts";
import { formatPinyin } from "./pinyin.ts";

export interface HistoryItem {
  word: string;
  traditional?: string;
  pinyin: string;
  jyutping?: string;
  definitions: string[];
  timestamp: number;
}

export class HistoryManager {
  private plugin: ChineseHoverDictPlugin;
  private items: HistoryItem[] = [];
  private maxItems: number = 50;

  constructor(plugin: ChineseHoverDictPlugin) {
    this.plugin = plugin;
  }

  async load(): Promise<void> {
    try {
      const data = await this.plugin.getPluginData();
      if (data && Array.isArray(data.history)) {
        this.items = data.history as HistoryItem[];
      }
    } catch {
      this.items = [];
    }
  }

  getItems(): HistoryItem[] {
    return [...this.items];
  }

  async add(match: MatchResult): Promise<void> {
    if (!match || !match.word) return;

    // Filter out previous occurrence if present
    this.items = this.items.filter((i) => i.word !== match.word);

    const firstEntry = match.entries[0];
    const simplified = firstEntry?.simplified || match.word;
    const trads = Array.from(
      new Set(
        match.entries
          .map((e) => e.traditional)
          .filter((t) => t && t !== simplified)
      )
    ).join(", ");

    const pinyinRaw = firstEntry?.pinyin || "";
    const pinyinAccented = formatPinyin(pinyinRaw, true);
    const jyutping = firstEntry?.jyutping || "";

    const defs: string[] = [];
    for (const e of match.entries) {
      for (const d of e.definitions) {
        const clean = d.replace(/\(CL:[^)]+\)/g, "").replace(/\[[^\]]+\]/g, "").trim();
        if (clean && !defs.includes(clean)) {
          defs.push(clean);
        }
        if (defs.length >= 3) break;
      }
      if (defs.length >= 3) break;
    }

    const newItem: HistoryItem = {
      word: match.word,
      traditional: trads || undefined,
      pinyin: pinyinAccented,
      jyutping: jyutping || undefined,
      definitions: defs.length > 0 ? defs : ["No definition"],
      timestamp: Date.now(),
    };

    this.items.unshift(newItem);

    const max = this.plugin.settings?.maxRecentHistory || 50;
    if (this.items.length > max) {
      this.items = this.items.slice(0, max);
    }

    // High-frequency lookup updates: memory is updated immediately, disk write is debounced
    await this.persist(true);
  }

  async remove(word: string): Promise<void> {
    this.items = this.items.filter((i) => i.word !== word);
    await this.persist();
  }

  async clear(): Promise<void> {
    this.items = [];
    await this.persist();
  }

  /** Flushes any pending debounced history write. */
  async flush(): Promise<void> {
    await this.plugin.flushPluginData();
  }

  private async persist(debounced: boolean = false): Promise<void> {
    try {
      await this.plugin.updatePluginData({ history: this.items }, debounced);
    } catch {
      // Persistence failures must never break lookups
    }
  }
}
