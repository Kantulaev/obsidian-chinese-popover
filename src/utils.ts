import { Notice } from "obsidian";
import { formatPinyin } from "./pinyin.ts";
import { generateAnkiTsv } from "./anki.ts";
import { generatePlecoFlashcards } from "./pleco.ts";
import { getLocalDateString, type VocabularyItem } from "./vocabulary.ts";
import type { ChineseDialect, PhoneticDisplay } from "./settings.ts";
import { t, tf } from "./i18n/index.ts";

/** Pre-compiled regex matching one or more Chinese Hanzi characters */
export const HAN_CHAR_RE = /\p{Script=Han}/u;
export const HAN_RUN_GLOBAL_RE = /\p{Script=Han}+/gu;

/**
 * Counts Unicode code points in a string without allocating an Array via Array.from().
 */
export function countCodePoints(text: string): number {
  let count = 0;
  for (let i = 0; i < text.length; i++) {
    const code = text.charCodeAt(i);
    if (code < 0xdc00 || code > 0xdfff || i === 0) {
      count++;
    }
  }
  return count;
}

/**
 * Triggers a browser download for a UTF-8 text file.
 * The object URL is revoked after a short delay so mobile WebKit can start the download.
 */
export function downloadTextFile(
  filename: string,
  content: string,
  mimeType: string = "text/plain;charset=utf-8;"
): void {
  const blob = new Blob([content], { type: mimeType });
  const url = URL.createObjectURL(blob);
  const doc = typeof activeDocument !== "undefined" ? activeDocument : document;
  const link = doc.createElement("a");
  link.href = url;
  link.download = filename;
  link.style.display = "none";
  // The link must be in the DOM for Firefox/Safari (Obsidian iOS) to start the download
  doc.body.appendChild(link);
  link.click();
  // Revoking immediately can cancel the download on iOS/WebKit
  window.setTimeout(() => {
    link.remove();
    URL.revokeObjectURL(url);
  }, 1000);
}

/**
 * Exports saved vocabulary items to Anki TSV or Pleco TXT format.
 */
export function exportVocabularyFile(
  items: VocabularyItem[],
  format: "anki" | "pleco",
  emptyNotice: string = t("ui.vocab_empty_star")
): boolean {
  if (!items || items.length === 0) {
    new Notice(emptyNotice);
    return false;
  }

  const dateTag = getLocalDateString();
  if (format === "anki") {
    const tsv = generateAnkiTsv(items);
    downloadTextFile(
      `Anki_Chinese_Vocabulary_${dateTag}.tsv`,
      tsv,
      "text/tab-separated-values;charset=utf-8;"
    );
    new Notice(tf("ui.exported_anki", { count: items.length }));
  } else {
    const txt = generatePlecoFlashcards(items);
    downloadTextFile(
      `Pleco_Chinese_Vocabulary_${dateTag}.txt`,
      txt,
      "text/plain;charset=utf-8;"
    );
    new Notice(tf("ui.exported_pleco", { count: items.length }));
  }
  return true;
}

/**
 * Formats Pinyin and/or Jyutping according to display preference and active dialect.
 */
export function formatPhoneticLabel(
  rawPinyin: string,
  jyutping: string | undefined,
  display: PhoneticDisplay,
  dialect: ChineseDialect,
  accented: boolean
): string {
  const pinyin = formatPinyin(rawPinyin || "", accented);
  const jyut = jyutping || "";

  if (!jyut || display === "pinyin") return pinyin;
  if (display === "jyutping") return jyut;
  if (display === "both") return pinyin ? `${pinyin} / ${jyut}` : jyut;
  // dialect_auto
  return dialect === "cantonese" ? (pinyin ? `${pinyin} / ${jyut}` : jyut) : pinyin;
}
