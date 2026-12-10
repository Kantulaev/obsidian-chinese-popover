import {
  Decoration,
  DecorationSet,
  EditorView,
  ViewPlugin,
  ViewUpdate,
} from "@codemirror/view";
import { EditorSelection, Extension, RangeSetBuilder } from "@codemirror/state";
import { Editor, MarkdownView, Menu, Notice, Platform, Plugin } from "obsidian";
import { DictionaryManager } from "./dictionary.ts";
import {
  ChineseDictSettings,
  ChineseDictSettingTab,
  DEFAULT_SETTINGS,
  ModifierKey,
  PhoneticDisplay,
} from "./settings.ts";
import { ContentBounds, DictTooltip, TargetRect } from "./tooltip.ts";
import { VocabularyManager } from "./vocabulary.ts";
import {
  ChineseVocabularyView,
  VIEW_TYPE_CHINESE_VOCABULARY,
} from "./vocabulary-view.ts";
import {
  applyChineseFontToDOM,
  CHINESE_FONT_MENU_ITEMS,
  CHINESE_FONT_SHORT_LABELS,
  ChineseFontPreset,
} from "./font.ts";
import { StrokeOrderModal } from "./stroke-order.ts";
import { addNoteToAnki, DEFAULT_ANKI_SETTINGS } from "./anki.ts";
import { formatPinyin } from "./pinyin.ts";
import { TextAnalyzerModal } from "./analyzer.ts";
import { createWordNote } from "./word-notes.ts";
import { convertToSimplified, convertToTraditional } from "./converter.ts";
import { WorksheetModal } from "./worksheet.ts";
import { HistoryManager } from "./history.ts";
import { ChineseSearchModal } from "./search-modal.ts";
import { setActiveLanguage } from "./i18n/index.ts";
import { exportVocabularyFile, HAN_CHAR_RE, HAN_RUN_GLOBAL_RE } from "./utils.ts";
import type { MatchResult } from "./dictionary.ts";

interface CodeMirrorEditor extends Editor {
  cm?: EditorView;
  cursorCoords?(
    primary?: boolean,
    mode?: string
  ): { left: number; right: number; top: number; bottom: number } | null;
}

export default class ChineseHoverDictPlugin extends Plugin {
  settings: ChineseDictSettings = DEFAULT_SETTINGS;
  dictionary!: DictionaryManager;
  vocabulary!: VocabularyManager;
  history!: HistoryManager;
  tooltip!: DictTooltip;

  private hoverTimeout: number | null = null;
  private hoverHideTimeout: number | null = null;
  private lastHoverCoords: { x: number; y: number } | null = null;
  private readerStatusBarItem: HTMLElement | null = null;
  private readerMobileDockEl: HTMLElement | null = null;
  private lastTouchTimestamp: number = 0;
  private touchTapStart: { x: number; y: number; time: number } | null = null;
  private lastHanziWrapState: boolean | null = null;

  // Single in-memory view of data.json. All managers write through this cache so
  // settings/history/vocabulary never overwrite each other with stale copies.
  private dataCache: Record<string, unknown> | null = null;
  private dataWriteChain: Promise<void> = Promise.resolve();
  private dataFlushTimer: number | null = null;

  override async onload(): Promise<void> {
    await this.loadSettings();
    setActiveLanguage(this.settings.uiLanguage);

    // Apply Chinese font settings to Obsidian workspace DOM
    this.applyCurrentFont();

    this.dictionary = new DictionaryManager(this);
    // Non-blocking background load: Obsidian launches instantly without freeze
    this.dictionary.load().catch((err) => {
      console.error("[Chinese Dict] Background load error:", err);
    });

    // Schedule lazy background download of default English CC-CEDICT pack after layout is fully ready
    this.app.workspace.onLayoutReady(() => {
      this.applyCurrentFont();
      this.updateReaderStatusBar();
      window.setTimeout(() => {
        this.dictionary.ensureDefaultEnglishDictPack().catch(() => {});
        this.dictionary.ensureActiveLanguageDictPack().catch(() => {});
        if (this.settings.enableReverseLookup) {
          this.dictionary.ensureReverseIndexReady();
        }
      }, 3000);
    });

    this.vocabulary = new VocabularyManager(this);
    this.vocabulary.load().catch((err) => {
      console.error("[Chinese Dict] Vocabulary load error:", err);
    });

    this.history = new HistoryManager(this);
    this.history.load().catch((err) => {
      console.error("[Chinese Dict] History load error:", err);
    });

    this.tooltip = new DictTooltip(this);

    // Register Reader Mode corner controls:
    // - Desktop: bottom-right Obsidian status bar
    // - Mobile / Tablet: floating bottom-right corner dock (status bar is hidden on phones)
    if (Platform.isMobile) {
      this.readerMobileDockEl = createDiv({ cls: "ch-reader-mobile-dock" });
      document.body.appendChild(this.readerMobileDockEl);
      this.registerEvent(
        this.app.workspace.on("active-leaf-change", () => {
          this.updateReaderStatusBar();
        })
      );
    } else {
      this.readerStatusBarItem = this.addStatusBarItem();
      this.readerStatusBarItem.addClass("ch-reader-status-bar");
    }
    this.updateReaderStatusBar();

    // Register Right Sidebar View for Vocabulary
    this.registerView(
      VIEW_TYPE_CHINESE_VOCABULARY,
      (leaf) => new ChineseVocabularyView(leaf, this)
    );

    // Ribbon icon to open Vocabulary in right sidebar
    this.addRibbonIcon(
      "book-marked",
      "Китайский словарик / Chinese Vocabulary",
      () => {
        void this.activateVocabularyView();
      }
    );

    // Register CodeMirror 6 extension for Live Preview and Source Mode
    this.registerEditorExtension(this.buildCodeMirrorExtension());

    // Wrap Chinese Hanzi runs in Reading View when editor font scope or Reader Mode styling is active
    this.registerMarkdownPostProcessor((el) => {
      if (!this.shouldWrapEditorHanzi()) return;
      if (!HAN_CHAR_RE.test(el.textContent || "")) return;

      const walker = document.createTreeWalker(el, NodeFilter.SHOW_TEXT);
      const textNodes: Text[] = [];
      let current = walker.nextNode();
      while (current) {
        if (
          current.nodeType === Node.TEXT_NODE &&
          current.textContent &&
          HAN_CHAR_RE.test(current.textContent) &&
          !(current.parentElement?.classList.contains("ch-dict-hanzi-run"))
        ) {
          textNodes.push(current as Text);
        }
        current = walker.nextNode();
      }

      for (const node of textNodes) {
        const text = node.textContent || "";
        HAN_RUN_GLOBAL_RE.lastIndex = 0;
        let match = HAN_RUN_GLOBAL_RE.exec(text);
        if (!match) continue;

        const frag = createFragment();
        let lastIdx = 0;
        while (match) {
          if (match.index > lastIdx) {
            frag.appendText(text.slice(lastIdx, match.index));
          }
          frag.createSpan({ cls: "ch-dict-hanzi-run", text: match[0] });
          lastIdx = match.index + match[0].length;
          match = HAN_RUN_GLOBAL_RE.exec(text);
        }
        if (lastIdx < text.length) {
          frag.appendText(text.slice(lastIdx));
        }
        node.parentNode?.replaceChild(frag, node);
      }
    });

    // Register Double-Click listener for Reading View (rendered Markdown)
    this.registerDomEvent(
      document,
      "dblclick",
      this.handleReadingViewDblClick.bind(this)
    );

    // Register MouseMove listener for Reading View (for hover trigger modes)
    this.registerDomEvent(
      document,
      "mousemove",
      this.handleReadingViewMouseMove.bind(this)
    );

    // Touch-friendly tap-to-lookup for Phone & Tablet in Reader Mode (ignores scroll gestures & long presses)
    this.registerDomEvent(
      document,
      "touchstart",
      (event: TouchEvent) => {
        this.lastTouchTimestamp = Date.now();
        if (event.touches.length !== 1) {
          this.touchTapStart = null;
          return;
        }
        const touch = event.touches[0];
        this.touchTapStart = { x: touch.clientX, y: touch.clientY, time: Date.now() };
      },
      { passive: true }
    );

    this.registerDomEvent(
      document,
      "touchmove",
      (event: TouchEvent) => {
        this.lastTouchTimestamp = Date.now();
        if (!this.touchTapStart || event.touches.length !== 1) {
          this.touchTapStart = null;
          return;
        }
        const touch = event.touches[0];
        if (Math.hypot(touch.clientX - this.touchTapStart.x, touch.clientY - this.touchTapStart.y) > 8) {
          this.touchTapStart = null;
        }
      },
      { passive: true }
    );

    this.registerDomEvent(
      document,
      "touchend",
      (event: TouchEvent) => {
        this.lastTouchTimestamp = Date.now();
        const start = this.touchTapStart;
        this.touchTapStart = null;
        if (!start || event.changedTouches.length !== 1) return;
        if (Date.now() - start.time > 380) return;

        const touch = event.changedTouches[0];
        if (Math.hypot(touch.clientX - start.x, touch.clientY - start.y) > 8) return;
        this.handleReaderTouchTap(touch.clientX, touch.clientY, event.target as HTMLElement | null);
      },
      { passive: true }
    );

    // Dismiss popover when mouse leaves the document window (in hover or reader modes)
    this.registerDomEvent(document, "mouseleave", () => {
      this.cancelHoverLookup();
      if (
        this.settings.readerMode ||
        this.settings.triggerMode === "hover" ||
        this.settings.triggerMode === "hover_modifier"
      ) {
        this.scheduleHoverHide(200);
      }
    });

    // Dismiss popover on click/pointer outside ONLY when popover is actually open AND not pinned
    this.registerDomEvent(document, "pointerdown", (event: PointerEvent) => {
      if (!this.tooltip.getIsOpen() || this.tooltip.getIsPinned()) return;
      if (event.pointerType === "touch" && this.settings.readerMode) return;
      const target = event.target as HTMLElement | null;
      if (target && !target.closest(".ch-dict-tooltip, .ch-reader-mobile-dock")) {
        this.tooltip.hide();
      }
    });

    // Handle Escape and One-Key Shortcuts when popover is active
    this.registerDomEvent(document, "keydown", (event: KeyboardEvent) => {
      if (!this.tooltip.getIsOpen()) return;

      // Escape always closes the popover (forces close even if pinned)
      if (event.key === "Escape") {
        this.tooltip.hide(true);
        return;
      }

      if (this.settings.enablePopoverHotkeys === false) return;

      // If user is actively typing inside an input/textarea or CodeMirror, do not trigger single-letter shortcuts
      const activeEl = document.activeElement as HTMLElement | null;
      const tag = activeEl?.tagName?.toLowerCase();
      const isInput = tag === "input" || tag === "textarea";
      const isEditor = activeEl?.closest(".cm-editor, .cm-content") !== null;

      if (isInput || isEditor) {
        return;
      }

      if (event.code === "Space" || event.key === "r" || event.key === "R") {
        event.preventDefault();
        this.pronounceActiveWord();
      } else if (event.key === "s" || event.key === "S") {
        event.preventDefault();
        void this.toggleStarActiveWord();
      } else if (event.key === "n" || event.key === "N") {
        event.preventDefault();
        void this.createActiveWordNote();
      } else if (event.key === "c" || event.key === "C") {
        event.preventDefault();
        this.copyActiveWord();
      } else if (event.key === "p" || event.key === "P") {
        event.preventDefault();
        this.tooltip.togglePin();
      }
    });

    // Dismiss popover on scroll ONLY if not pinned
    this.registerDomEvent(
      document,
      "scroll",
      (event: Event) => {
        if (!this.tooltip.getIsOpen() || this.tooltip.getIsPinned()) return;
        const target = event.target as HTMLElement | null;
        // Scrolling inside the popover itself (long definitions) must not close it
        if (target?.closest?.(".ch-dict-tooltip")) return;
        this.tooltip.hide();
      },
      true
    );

    // Persist any debounced writes when the app is backgrounded or closed (critical on mobile)
    this.registerDomEvent(document, "visibilitychange", () => {
      if (document.visibilityState === "hidden") {
        void this.flushPluginData();
      }
    });
    this.registerDomEvent(window, "pagehide", () => {
      void this.flushPluginData();
    });

    // ==========================================
    // COMMAND PALETTE & HOTKEY REGISTRATIONS
    // ==========================================

    // 1. Look up word under cursor / selection
    this.addCommand({
      id: "lookup-word-at-cursor",
      name: "Найти слово под курсором или выделением / Look up word under cursor",
      checkCallback: (checking: boolean) => {
        const activeView = this.app.workspace.getActiveViewOfType(MarkdownView);
        if (!activeView) return false;
        if (checking) return true;

        if (activeView.getMode() === "source" && activeView.editor) {
          this.lookupAtEditorCursor(activeView.editor);
        } else {
          this.lookupAtReadingView();
        }
        return true;
      },
    });

    // 2. Pronounce current / active word
    this.addCommand({
      id: "pronounce-active-word",
      name: "Озвучить текущее слово / Pronounce active word",
      callback: () => {
        this.pronounceActiveWord();
      },
    });

    // 3. Copy current word and definition
    this.addCommand({
      id: "copy-active-word",
      name: "Скопировать карточку слова / Copy active word card",
      callback: () => {
        this.copyActiveWord();
      },
    });

    // 4. Switch dialect (Cantonese <-> Mandarin)
    this.addCommand({
      id: "switch-dialect",
      name: "Переключить диалект (Кантонский <-> Путунхуа) / Switch Dialect",
      callback: async () => {
        await this.switchDialect();
      },
    });

    // 5. Cycle phonetic display mode (Both -> Pinyin -> Jyutping -> Auto)
    this.addCommand({
      id: "cycle-phonetic-display",
      name: "Переключить режим фонетики (Оба / Пиньинь / Ютпинг) / Cycle Phonetic Display",
      callback: async () => {
        await this.cyclePhoneticDisplay();
      },
    });

    // 6. Toggle Chinese Dictionary on/off
    this.addCommand({
      id: "toggle-chinese-hover-dict",
      name: "Включить/выключить словарь / Toggle Chinese Dictionary",
      callback: async () => {
        this.settings.enabled = !this.settings.enabled;
        await this.saveSettings();
        if (!this.settings.enabled) {
          this.tooltip.hide();
        }
        new Notice(
          `Китайский словарь: ${
            this.settings.enabled ? "Включен (Enabled)" : "Отключен (Disabled)"
          }`
        );
      },
    });

    // 7. Close Popover
    this.addCommand({
      id: "close-popover",
      name: "Закрыть всплывающее окно словаря / Close Popover",
      checkCallback: (checking: boolean) => {
        if (!this.tooltip.getIsOpen()) return false;
        if (checking) return true;
        this.tooltip.hide();
        return true;
      },
    });

    // 8. Open Personal Vocabulary in Sidebar
    this.addCommand({
      id: "open-chinese-vocabulary",
      name: "Открыть словарик в боковой панели / Open vocabulary in sidebar",
      callback: () => {
        void this.activateVocabularyView();
      },
    });

    // 9. Star or unstar word under cursor / selection
    this.addCommand({
      id: "toggle-star-active-word",
      name: "Добавить или удалить слово из словарика / Star or unstar word",
      checkCallback: (checking: boolean) => {
        const activeView = this.app.workspace.getActiveViewOfType(MarkdownView);
        if (!activeView && !this.tooltip.getIsOpen()) return false;
        if (checking) return true;
        void this.toggleStarActiveWord();
        return true;
      },
    });

    // 10. Toggle Reader Mode
    this.addCommand({
      id: "toggle-reader-mode",
      name: "Переключить режим быстрого чтения / Toggle Reader Mode",
      callback: () => {
        void this.toggleReaderMode();
      },
    });

    // 11. Stroke Order Animation Modal
    this.addCommand({
      id: "show-stroke-order",
      name: "Показать порядок черт иероглифа / Show Stroke Order Animation",
      checkCallback: (checking: boolean) => {
        const activeView = this.app.workspace.getActiveViewOfType(MarkdownView);
        if (!activeView && !this.tooltip.getIsOpen()) return false;
        if (checking) return true;

        const ctx = this.resolveActiveWordContext();
        if (ctx?.word) {
          new StrokeOrderModal(this.app, ctx.word).open();
        } else {
          new Notice("Не найден китайский иероглиф под курсором или в выделении.");
        }
        return true;
      },
    });

    // 12 & 13. Add Ruby Pinyin / Jyutping to selection
    const registerRubyCommand = (dialect: "pinyin" | "jyutping", id: string, name: string, msg: string) => {
      this.addCommand({
        id,
        name,
        checkCallback: (checking: boolean) => {
          const activeView = this.app.workspace.getActiveViewOfType(MarkdownView);
          const sel = activeView?.editor?.getSelection().trim();
          if (!activeView?.editor || !sel) return false;
          if (checking) return true;
          activeView.editor.replaceSelection(this.convertTextToRuby(sel, dialect));
          new Notice(msg);
          return true;
        },
      });
    };
    registerRubyCommand("pinyin", "add-ruby-pinyin", "Добавить пиньинь (Ruby/Furigana) к выделенному тексту / Add Ruby Pinyin", "Пиньинь (Ruby) добавлен над текстом!");
    registerRubyCommand("jyutping", "add-ruby-jyutping", "Добавить ютпинг (Ruby/Furigana) к выделенному тексту / Add Ruby Jyutping", "Ютпинг (Ruby) добавлен над текстом!");

    // 14. Export Vocabulary to Anki TSV file
    this.addCommand({
      id: "export-vocabulary-anki-tsv",
      name: "Экспорт словарика в файл Anki (.tsv) / Export Vocabulary to Anki TSV",
      callback: () => {
        exportVocabularyFile(this.vocabulary.getItems(), "anki");
      },
    });

    // 15. Direct Sync to AnkiConnect
    this.addCommand({
      id: "sync-vocabulary-ankiconnect",
      name: "Синхронизировать словарик с AnkiConnect / Sync to AnkiConnect",
      callback: async () => {
        const items = this.vocabulary.getItems();
        if (items.length === 0) {
          new Notice("Словарик пуст!");
          return;
        }
        new Notice("Начата синхронизация с AnkiConnect...");
        let count = 0;
        for (const item of items) {
          if (await addNoteToAnki(this.settings.anki, item)) count++;
        }
        new Notice(`Синхронизация завершена: ${count} карточек отправлено в Anki.`);
      },
    });

    // 16. Text Difficulty & HSK Analyzer
    this.addCommand({
      id: "analyze-text-difficulty",
      name: "Анализатор сложности текста и уровни HSK / Analyze Text Difficulty & HSK",
      callback: () => {
        const activeView = this.app.workspace.getActiveViewOfType(MarkdownView);
        const text = activeView?.editor
          ? (activeView.editor.getSelection().trim() || activeView.editor.getValue())
          : "";
        if (!text) {
          new Notice("Нет открытого текста для анализа сложности по HSK.");
          return;
        }
        new TextAnalyzerModal(this.app, text).open();
      },
    });

    // 17. Create Zettelkasten Word Note
    this.addCommand({
      id: "create-word-note",
      name: "Создать атомную заметку слова (Zettelkasten) / Create Word Note",
      checkCallback: (checking: boolean) => {
        const activeView = this.app.workspace.getActiveViewOfType(MarkdownView);
        if (!activeView && !this.tooltip.getIsOpen()) return false;
        if (checking) return true;
        void this.createActiveWordNote();
        return true;
      },
    });

    // 18 & 19. Convert Selection between Simplified and Traditional Chinese
    const registerScriptCommand = (id: string, name: string, fn: (s: string) => string, msg: string) => {
      this.addCommand({
        id,
        name,
        checkCallback: (checking: boolean) => {
          const activeView = this.app.workspace.getActiveViewOfType(MarkdownView);
          const sel = activeView?.editor?.getSelection();
          if (!activeView?.editor || !sel) return false;
          if (checking) return true;
          activeView.editor.replaceSelection(fn(sel));
          new Notice(msg);
          return true;
        },
      });
    };
    registerScriptCommand("convert-to-traditional", "Преобразовать выделенный текст в традиционные иероглифы (繁體) / Convert to Traditional", convertToTraditional, "Преобразовано в традиционные иероглифы (繁體)!");
    registerScriptCommand("convert-to-simplified", "Преобразовать выделенный текст в упрощенные иероглифы (简体) / Convert to Simplified", convertToSimplified, "Преобразовано в упрощенные иероглифы (简体)!");

    // 20. Speak Selected Text (TTS Cantonese / Mandarin)
    this.addCommand({
      id: "speak-selected-text",
      name: "Озвучить выделенный фрагмент текста (TTS) / Speak Selected Text",
      checkCallback: (checking: boolean) => {
        const activeView = this.app.workspace.getActiveViewOfType(MarkdownView);
        const sel = activeView?.editor?.getSelection().trim();
        if (!activeView?.editor || !sel) return false;
        if (checking) return true;
        this.tooltip.playSpeech(sel, this.settings);
        return true;
      },
    });

    // 21. Export Pleco Flashcards (.txt)
    this.addCommand({
      id: "export-pleco-flashcards",
      name: "Экспорт словарика в Pleco (.txt) / Export Pleco Flashcards",
      callback: () => {
        exportVocabularyFile(this.vocabulary.getItems(), "pleco");
      },
    });

    // 22. Open Calligraphy Worksheets (米字格)
    this.addCommand({
      id: "open-calligraphy-worksheets",
      name: "Открыть каллиграфические прописи (米字格) / Print Calligraphy Worksheets",
      callback: () => {
        const items = this.vocabulary.getItems();
        if (items.length === 0) {
          new Notice("Словарик пока пуст! Добавьте слова ⭐.");
          return;
        }
        new WorksheetModal(this.app, items).open();
      },
    });

    // 23. Quick Search Dictionary (Spotlight Modal)
    this.addCommand({
      id: "search-chinese-dictionary",
      name: "Быстрый поиск в китайском словаре (Spotlight) / Search Chinese Dictionary",
      callback: () => {
        new ChineseSearchModal(this.app, this).open();
      },
    });

    // 24. Toggle Pin / Sticky Mode for Popover
    this.addCommand({
      id: "toggle-pin-popover",
      name: "Закрепить или открепить карточку словаря (Pin/Sticky) / Toggle Pin Popover",
      checkCallback: (checking: boolean) => {
        if (!this.tooltip.getIsOpen()) return false;
        if (checking) return true;
        this.tooltip.togglePin();
        return true;
      },
    });

    // Add Settings Tab
    this.addSettingTab(new ChineseDictSettingTab(this.app, this));
  }

  override onunload(): void {
    this.cancelHoverLookup();
    this.cancelHoverHide();
    void this.flushPluginData();
    if (this.readerMobileDockEl) {
      this.readerMobileDockEl.remove();
      this.readerMobileDockEl = null;
    }
    document.body.classList.remove("ch-dict-reader-active", "ch-dict-font-entire-editor");
    if (this.tooltip) {
      this.tooltip.destroy();
    }
  }

  /**
   * Returns the full cached contents of data.json (settings + history + vocabulary).
   * Loaded once per session, then kept in memory as the single source of truth.
   */
  async getPluginData(): Promise<Record<string, unknown>> {
    if (this.dataCache) return this.dataCache;
    try {
      const loaded = (await this.loadData()) as Record<string, unknown> | null;
      this.dataCache = loaded ?? {};
    } catch {
      this.dataCache = {};
    }
    return this.dataCache;
  }

  /**
   * Merges a partial update into data.json and persists it through a serialized queue.
   * Pass `debounce = true` for high-frequency updates (lookup history).
   */
  async updatePluginData(
    patch: Record<string, unknown>,
    debounce: boolean = false
  ): Promise<void> {
    const data = await this.getPluginData();
    Object.assign(data, patch);
    if (debounce) {
      this.scheduleDataFlush();
      return;
    }
    await this.flushPluginData();
  }

  /** Immediately writes the cached data.json snapshot to disk. */
  async flushPluginData(): Promise<void> {
    if (this.dataFlushTimer !== null) {
      window.clearTimeout(this.dataFlushTimer);
      this.dataFlushTimer = null;
    }
    const data = this.dataCache;
    if (!data) return;
    // Always persist the latest in-memory settings (they are mutated directly by UI handlers)
    Object.assign(data, this.settings);
    this.dataWriteChain = this.dataWriteChain
      .then(() => this.saveData(data))
      .catch((err) => {
        console.error("[Chinese Dict] Failed to save plugin data:", err);
      });
    await this.dataWriteChain;
  }

  private scheduleDataFlush(): void {
    if (this.dataFlushTimer !== null) return;
    this.dataFlushTimer = window.setTimeout(() => {
      this.dataFlushTimer = null;
      void this.flushPluginData();
    }, 600);
  }

  async loadSettings(): Promise<void> {
    const raw = (await this.loadData()) as Record<string, unknown> | null;
    this.dataCache = raw ?? {};
    // History and vocabulary live in the same data.json but are owned by their managers.
    const {
      history: _history,
      vocabulary: _vocabulary,
      ...loaded
    } = this.dataCache;
    this.settings = Object.assign(
      {},
      DEFAULT_SETTINGS,
      loaded as Partial<ChineseDictSettings>
    );

    // Deep-merge nested settings so newly added defaults survive plugin upgrades
    const loadedAnki = (loaded as Partial<ChineseDictSettings>).anki;
    this.settings.anki = {
      ...DEFAULT_ANKI_SETTINGS,
      ...(loadedAnki || {}),
      tags: Array.isArray(loadedAnki?.tags)
        ? [...loadedAnki.tags]
        : [...DEFAULT_ANKI_SETTINGS.tags],
    };
    this.settings.installedDictPacks = Array.isArray(this.settings.installedDictPacks)
      ? this.settings.installedDictPacks.filter((id) => typeof id === "string")
      : [...DEFAULT_SETTINGS.installedDictPacks];
    if (
      this.settings.activeDictPack &&
      !this.settings.installedDictPacks.includes(this.settings.activeDictPack)
    ) {
      this.settings.installedDictPacks.push(this.settings.activeDictPack);
    }

    if (loaded && loaded.toneColoring === "phonetics" && !loaded.toneColoringExplicit) {
      this.settings.toneColoring = "off";
    }
    if (
      typeof this.settings.readerModeFontScale !== "number" ||
      Number.isNaN(this.settings.readerModeFontScale)
    ) {
      this.settings.readerModeFontScale = DEFAULT_SETTINGS.readerModeFontScale;
    }
    setActiveLanguage(this.settings.uiLanguage);
  }

  async saveSettings(): Promise<void> {
    setActiveLanguage(this.settings.uiLanguage);
    await this.updatePluginData({ ...this.settings });
  }

  /**
   * Checks whether the user is holding down the configured modifier key
   */
  private checkModifier(
    event: MouseEvent | KeyboardEvent,
    modifier: ModifierKey
  ): boolean {
    switch (modifier) {
      case "Alt":
        return event.altKey;
      case "Shift":
        return event.shiftKey;
      case "Control":
        return event.ctrlKey;
      case "Meta":
        return event.metaKey;
      default:
        return false;
    }
  }

  /**
   * Accurately determines the inner text content bounds (excluding left/right blank margins).
   */
  public getContentBounds(
    targetEl?: HTMLElement | null,
    editorView?: EditorView
  ): ContentBounds {
    // 1. Check if clicked element or its ancestors has a sizer
    if (targetEl) {
      const sizer = targetEl.closest(
        ".cm-sizer, .markdown-preview-sizer"
      );
      if (sizer instanceof HTMLElement) {
        return this.getSizerInnerBounds(sizer);
      }

      // Check if inside a line or paragraph
      const line = targetEl.closest(
        ".cm-line, p, h1, h2, h3, h4, h5, h6, li, pre, blockquote"
      );
      if (line) {
        const rect = line.getBoundingClientRect();
        if (rect.width > 100) {
          return {
            left: rect.left,
            right: rect.right,
            top: rect.top,
            bottom: rect.bottom,
          };
        }
      }
    }

    // 2. Check editorView's sizer or line
    if (editorView) {
      const sizer = editorView.dom.querySelector(
        ".cm-sizer"
      );
      if (sizer instanceof HTMLElement) {
        return this.getSizerInnerBounds(sizer);
      }
      const line = editorView.dom.querySelector(".cm-line");
      if (line) {
        const rect = line.getBoundingClientRect();
        if (rect.width > 100) {
          return {
            left: rect.left,
            right: rect.right,
            top: rect.top,
            bottom: rect.bottom,
          };
        }
      }
    }

    // 3. Check active leaf in Obsidian workspace
    const leaf =
      document.querySelector(".workspace-leaf.mod-active") || document;
    const sizer = leaf.querySelector(
      ".cm-sizer, .markdown-preview-sizer"
    );
    if (sizer instanceof HTMLElement) {
      return this.getSizerInnerBounds(sizer);
    }

    const anyLine = leaf.querySelector(
      ".cm-line, .markdown-preview-section p, .markdown-rendered p"
    );
    if (anyLine) {
      const rect = anyLine.getBoundingClientRect();
      if (rect.width > 100) {
        return {
          left: rect.left,
          right: rect.right,
          top: rect.top,
          bottom: rect.bottom,
        };
      }
    }

    // 4. Default fallback: window margins
    const win = (typeof activeWindow !== "undefined" && activeWindow) ? activeWindow : window;
    return {
      left: 10,
      right: win.innerWidth - 10,
      top: 10,
      bottom: win.innerHeight - 10,
    };
  }

  private getSizerInnerBounds(sizer: HTMLElement): ContentBounds {
    const rect = sizer.getBoundingClientRect();
    const style = (sizer.win || window).getComputedStyle(sizer);
    const padLeft = parseFloat(style.paddingLeft) || 0;
    const padRight = parseFloat(style.paddingRight) || 0;
    return {
      left: rect.left + padLeft,
      right: rect.right - padRight,
      top: rect.top,
      bottom: rect.bottom,
    };
  }

  /**
   * CodeMirror 6 extension for Live Preview and Source mode
   */
  private buildCodeMirrorExtension(): Extension {
    const isHanziStylingEnabled = () => this.shouldWrapEditorHanzi();
    return [
      // Mouse selection style facet: intelligently highlights the exact Chinese word / phrase
      // (2-, 3-, or 4-character chengyu / compound word) so the editor selection and dictionary match 100%!
      EditorView.mouseSelectionStyle.of((view: EditorView, event: MouseEvent) => {
        if (!this.settings.enabled || event.button !== 0 || event.detail !== 2) {
          return null;
        }

        const pos = view.posAtCoords({ x: event.clientX, y: event.clientY });
        if (pos === null) return null;

        const line = view.state.doc.lineAt(pos);
        const lineOffset = pos - line.from;
        const charAtOffset = line.text[lineOffset];
        if (!charAtOffset || !this.dictionary.isChinese(charAtOffset)) {
          return null;
        }

        // 1. Check Cantonese phrases if enabled
        let match = this.settings.selectCantonesePhrases
          ? this.dictionary.findCantonesePhraseAtOffset(
              line.text,
              lineOffset,
              this.settings.maxWordLength
            )
          : null;

        // 2. Look up dictionary word at offset (2-, 3-, or 4-character word)
        if (!match) {
          match = this.dictionary.findWordAtOffset(
            line.text,
            lineOffset,
            this.settings.maxWordLength
          );
        }

        if (!match || match.start === undefined || match.end === undefined) {
          return null;
        }

        const start = line.from + match.start;
        const end = line.from + match.end;

        return {
          get(curEvent: MouseEvent, _extend: boolean, multiple: boolean) {
            let range = EditorSelection.range(start, end);
            const curPos = view.posAtCoords({
              x: curEvent.clientX,
              y: curEvent.clientY,
            });
            if (curPos !== null) {
              if (curPos < start) {
                range = EditorSelection.range(end, curPos);
              } else if (curPos > end) {
                range = EditorSelection.range(start, curPos);
              }
            }
            if (multiple) {
              return view.state.selection.addRange(range);
            }
            return EditorSelection.create([range]);
          },
          update(_update: unknown) {},
        };
      }),
      EditorView.domEventHandlers({
        dblclick: (event: MouseEvent, view: EditorView) => {
          if (!this.settings.enabled) return;
          if (this.settings.triggerMode === "command_only") return;
          if (this.settings.triggerMode === "hover") return;

          const target = event.target as HTMLElement | null;
          const bounds = this.getContentBounds(target, view);
          this.handleEditorLookup(event.clientX, event.clientY, view, bounds, false);
        },
        mousemove: (event: MouseEvent, view: EditorView) => {
          if (!this.settings.enabled) return;
          if (Date.now() - this.lastTouchTimestamp < 900) return;
          const mode = this.settings.triggerMode;
          const isReader = this.settings.readerMode;
          if (mode !== "hover" && mode !== "hover_modifier" && !isReader) return;

          if (mode === "hover_modifier" && !isReader) {
            if (!this.checkModifier(event, this.settings.hoverModifierKey)) {
              this.cancelHoverLookup();
              return;
            }
          }

          // Fast jitter guard before DOM traversal
          if (this.lastHoverCoords && this.hoverTimeout !== null) {
            if (Math.hypot(event.clientX - this.lastHoverCoords.x, event.clientY - this.lastHoverCoords.y) < 4) {
              return;
            }
          }

          const target = event.target as HTMLElement | null;
          if (target?.closest(".ch-dict-tooltip")) {
            this.cancelHoverLookup();
            this.cancelHoverHide();
            return;
          }

          this.scheduleHoverLookup(
            event.clientX,
            event.clientY,
            view,
            undefined,
            target || undefined
          );
        },
        mouseleave: () => {
          this.cancelHoverLookup();
          if (
            this.settings.readerMode ||
            this.settings.triggerMode === "hover" ||
            this.settings.triggerMode === "hover_modifier"
          ) {
            this.scheduleHoverHide(200);
          }
        },
      }),
      ViewPlugin.fromClass(
        class {
          decorations: DecorationSet;
          wasEnabled: boolean;
          constructor(view: EditorView) {
            this.wasEnabled = isHanziStylingEnabled();
            this.decorations = this.buildDecorations(view);
          }
          update(update: ViewUpdate) {
            const nowEnabled = isHanziStylingEnabled();
            if (nowEnabled !== this.wasEnabled || update.docChanged || update.viewportChanged) {
              this.wasEnabled = nowEnabled;
              this.decorations = this.buildDecorations(update.view);
            }
          }
          buildDecorations = (view: EditorView): DecorationSet => {
            const builder = new RangeSetBuilder<Decoration>();
            if (!isHanziStylingEnabled()) {
              return builder.finish();
            }
            const mark = Decoration.mark({ class: "ch-dict-hanzi-run" });
            for (const { from, to } of view.visibleRanges) {
              const text = view.state.doc.sliceString(from, to);
              HAN_RUN_GLOBAL_RE.lastIndex = 0;
              let m = HAN_RUN_GLOBAL_RE.exec(text);
              while (m) {
                builder.add(from + m.index, from + m.index + m[0].length, mark);
                m = HAN_RUN_GLOBAL_RE.exec(text);
              }
            }
            return builder.finish();
          };
        },
        { decorations: (v) => v.decorations }
      ),
    ];
  }

  /**
   * Calculates the exact bounding rectangle for a text range in CodeMirror
   */
  private getEditorTargetRect(
    view: EditorView,
    from: number,
    to: number
  ): TargetRect | undefined {
    try {
      const startCoords = view.coordsAtPos(from);
      const endCoords = view.coordsAtPos(to, -1) || view.coordsAtPos(to);
      if (!startCoords || !endCoords) {
        const single = startCoords || endCoords;
        return single
          ? {
              left: single.left,
              right: single.right,
              top: single.top,
              bottom: single.bottom,
            }
          : undefined;
      }

      // Check for multiline wrap: if from and to are on different lines
      if (Math.abs(startCoords.top - endCoords.top) > 10) {
        return {
          left: startCoords.left,
          right: startCoords.right + 20,
          top: startCoords.top,
          bottom: startCoords.bottom,
        };
      }

      return {
        left: Math.min(startCoords.left, endCoords.left),
        right: Math.max(startCoords.right, endCoords.right),
        top: Math.min(startCoords.top, endCoords.top),
        bottom: Math.max(startCoords.bottom, endCoords.bottom),
      };
    } catch {
      return undefined;
    }
  }

  /**
   * Calculates the exact bounding rectangle for a text node range in Reading View
   */
  private getReadingViewTargetRect(
    textNode: Node,
    start: number,
    end: number
  ): TargetRect | undefined {
    try {
      const doc = textNode.ownerDocument ?? document;
      const range = doc.createRange();
      range.setStart(textNode, start);
      range.setEnd(textNode, end);
      const rect = range.getBoundingClientRect();
      if (rect.width > 0 && rect.height > 0) {
        return {
          left: rect.left,
          right: rect.right,
          top: rect.top,
          bottom: rect.bottom,
        };
      }
    } catch {
      // ignore
    }
    return undefined;
  }

  private verifyPointTarget(
    clientX: number,
    clientY: number,
    rect: TargetRect | undefined,
    isHover: boolean,
    isTap: boolean
  ): boolean {
    if (!isHover && !isTap) return true;
    if (this.isPointOverTargetRect(clientX, clientY, rect, isTap ? 12 : 2)) {
      return true;
    }
    if (isHover && this.tooltip.getIsOpen() && !this.tooltip.getIsPinned()) {
      this.scheduleHoverHide();
    }
    return false;
  }

  /**
   * Handles single-tap lookup on phones & tablets when Reader Mode is active
   */
  private handleReaderTouchTap(
    clientX: number,
    clientY: number,
    target: HTMLElement | null
  ): void {
    if (!this.settings.enabled || !this.settings.readerMode || !target) return;
    if (
      target.closest(
        ".ch-dict-tooltip, .ch-reader-mobile-dock, a, button, input, textarea, select, .task-list-item-checkbox, .cm-fold-indicator, .clickable-icon"
      )
    ) {
      return;
    }

    let matched = false;
    const editorEl = target.closest(".cm-editor");
    if (editorEl) {
      // Resolve the exact CodeMirror instance from the tapped DOM node,
      // so split panes and popout windows work correctly.
      const view = EditorView.findFromDOM(editorEl as HTMLElement);
      if (view) {
        const bounds = this.getContentBounds(target, view);
        matched = this.handleEditorLookup(clientX, clientY, view, bounds, false, true);
      }
    } else {
      const container = target.closest(".markdown-rendered, .markdown-preview-view");
      if (container instanceof HTMLElement) {
        const bounds = this.getContentBounds(target, undefined);
        matched = this.handleReadingViewLookup(
          clientX,
          clientY,
          container,
          bounds,
          undefined,
          false,
          true
        );
      }
    }

    if (!matched && this.tooltip.getIsOpen() && !this.tooltip.getIsPinned()) {
      this.tooltip.hide();
    }
  }

  /**
   * Handles lookup at exact pixel coordinates in CodeMirror
   */
  private handleEditorLookup(
    clientX: number,
    clientY: number,
    view: EditorView,
    bounds?: ContentBounds,
    isHover: boolean = false,
    isTap: boolean = false
  ): boolean {
    if (!this.dictionary.isReady()) {
      if (!isHover && !isTap) {
        new Notice("Dictionary is still loading, please wait a moment...", 2000);
      }
      return false;
    }

    // If mouse/tap is inside tooltip, do not trigger and cancel hide
    if (this.tooltip.getIsOpen()) {
      const tooltipEl = this.tooltip.getElement();
      const rect = tooltipEl.getBoundingClientRect();
      if (
        clientX >= rect.left &&
        clientX <= rect.right &&
        clientY >= rect.top &&
        clientY <= rect.bottom
      ) {
        this.cancelHoverLookup();
        this.cancelHoverHide();
        return true;
      }
    }

    const pos = view.posAtCoords({ x: clientX, y: clientY });
    if (pos === null) {
      if (isHover && this.tooltip.getIsOpen() && !this.tooltip.getIsPinned()) {
        this.scheduleHoverHide();
      }
      return false;
    }

    const line = view.state.doc.lineAt(pos);
    const lineText = line.text;
    const lineOffset = pos - line.from;
    const resolvedBounds = bounds || this.getContentBounds(null, view);
    const context = this.settings.autoSaveContextSentence
      ? this.extractContextSentence(lineText, lineOffset)
      : undefined;

    // 1. Act on Obsidian's internal selection:
    // If double-click or drag-selection highlighted text (e.g. 2-character word or 4-character chengyu),
    // look it up directly with full compound synthesis so selection and popup match 100%!
    const lineMatch = this.dictionary.findWordAtOffset(
      lineText,
      lineOffset,
      Math.max(this.settings.maxWordLength || 12, 12)
    );

    let selectedText = "";
    let selStart: number | undefined = undefined;
    let selEnd: number | undefined = undefined;

    const selection = view.state.selection.main;
    if (!selection.empty && pos >= selection.from - 1 && pos <= selection.to + 1) {
      selectedText = view.state.sliceDoc(selection.from, selection.to).trim();
      selStart = selection.from;
      selEnd = selection.to;
    }

    if (!selectedText) {
      const domSel = (view.dom.win || window).getSelection();
      const domText = domSel ? domSel.toString().trim() : "";
      if (domText && this.dictionary.isChinese(domText)) {
        selectedText = domText;
      }
    }

    // If lineMatch is a longer, complete dictionary entry enclosing or extending the selection (e.g. 活到老，学到老)
    if (lineMatch && (!selectedText || (lineMatch.length > Array.from(selectedText).length && lineMatch.word.includes(selectedText)))) {
      const matchStart = line.from + (lineMatch.start ?? lineOffset);
      const matchEnd = line.from + (lineMatch.end ?? (lineOffset + lineMatch.length));
      const targetRect = this.getEditorTargetRect(view, matchStart, matchEnd);

      if (!this.verifyPointTarget(clientX, clientY, targetRect, isHover, isTap)) {
        return false;
      }

      if (this.tooltip.getIsOpen() && this.tooltip.getCurrentWord() === lineMatch.word) {
        this.cancelHoverHide();
        return true;
      }

      this.cancelHoverHide();
      if (
        !isHover &&
        !isTap &&
        selStart !== undefined &&
        lineMatch.start !== undefined &&
        lineMatch.end !== undefined &&
        line.from + lineMatch.start <= selStart &&
        line.from + lineMatch.end >= (selEnd ?? selStart)
      ) {
        try {
          view.dispatch({
            selection: { anchor: line.from + lineMatch.start, head: line.from + lineMatch.end },
          });
        } catch {
          // ignore selection update error
        }
      }
      this.tooltip.show(
        lineMatch,
        clientX,
        clientY,
        this.settings,
        resolvedBounds,
        context,
        targetRect
      );
      return true;
    }

    if (selectedText && this.dictionary.isChinese(selectedText)) {
      const wordFrom = selStart ?? pos;
      const wordTo = selEnd ?? (pos + Array.from(selectedText).length);
      const targetRect = this.getEditorTargetRect(view, wordFrom, wordTo);

      if (!this.verifyPointTarget(clientX, clientY, targetRect, isHover, isTap)) {
        return false;
      }

      if (this.tooltip.getIsOpen() && this.tooltip.getCurrentWord() === selectedText) {
        this.cancelHoverHide();
        return true;
      }

      const directEntries = this.dictionary.getOrSynthesize(selectedText);
      if (directEntries && directEntries.length > 0) {
        this.cancelHoverHide();
        this.tooltip.show(
          {
            word: selectedText,
            entries: directEntries,
            length: Array.from(selectedText).length,
            start: selStart,
            end: selEnd,
          },
          clientX,
          clientY,
          this.settings,
          resolvedBounds,
          context,
          targetRect
        );
        return true;
      }

      const match = this.dictionary.findLongestMatch(
        selectedText,
        this.settings.maxWordLength || 12
      );
      if (match) {
        this.cancelHoverHide();
        this.tooltip.show(
          {
            word: match.word,
            entries: match.entries,
            length: match.length,
            start: selStart,
            end: selEnd,
          },
          clientX,
          clientY,
          this.settings,
          resolvedBounds,
          context,
          targetRect
        );
        return true;
      }
    } else if (selectedText && this.settings.enableReverseLookup) {
      const wordFrom = selStart ?? pos;
      const wordTo = selEnd ?? (pos + selectedText.length);
      const targetRect = this.getEditorTargetRect(view, wordFrom, wordTo);
      if (!this.verifyPointTarget(clientX, clientY, targetRect, isHover, isTap)) {
        return false;
      }
      const rev = this.dictionary.lookupReverse(selectedText, this.settings.reverseLookupLanguage);
      if (rev) {
        this.cancelHoverHide();
        this.tooltip.show(
          { ...rev, start: selStart, end: selEnd },
          clientX,
          clientY,
          this.settings,
          resolvedBounds,
          context,
          targetRect
        );
        return true;
      }
    }

    // 2. Fallback: if selection is empty (e.g. hover/tap trigger), find word at pos
    const match = this.dictionary.findWordAtOffset(
      lineText,
      lineOffset,
      this.settings.maxWordLength
    );

    if (match) {
      const absStart = match.start !== undefined ? line.from + match.start : (line.from + lineOffset);
      const absEnd = match.end !== undefined ? line.from + match.end : (absStart + match.length);
      const targetRect = this.getEditorTargetRect(view, absStart, absEnd);

      if (!this.verifyPointTarget(clientX, clientY, targetRect, isHover, isTap)) {
        return false;
      }

      if (this.tooltip.getIsOpen() && this.tooltip.getCurrentWord() === match.word) {
        this.cancelHoverHide();
        return true;
      }

      this.cancelHoverHide();
      if (!isHover && !isTap && absStart !== undefined && absEnd !== undefined) {
        // Synchronize editor selection to match the dictionary word exactly on double-click
        view.dispatch({
          selection: { anchor: absStart, head: absEnd },
        });
      }
      this.tooltip.show(
        { ...match, start: absStart, end: absEnd },
        clientX,
        clientY,
        this.settings,
        resolvedBounds,
        context,
        targetRect
      );
      return true;
    } else if (this.settings.enableReverseLookup) {
      const foreignMatch = this.extractForeignWordRangeAtOffset(lineText, lineOffset);
      if (foreignMatch) {
        const targetRect = this.getEditorTargetRect(
          view,
          line.from + foreignMatch.start,
          line.from + foreignMatch.end
        );
        if (!this.verifyPointTarget(clientX, clientY, targetRect, isHover, isTap)) {
          return false;
        }
        const rev = this.dictionary.lookupReverse(foreignMatch.word, this.settings.reverseLookupLanguage);
        if (rev) {
          if (this.tooltip.getIsOpen() && this.tooltip.getCurrentWord() === rev.word) {
            this.cancelHoverHide();
            return true;
          }
          this.cancelHoverHide();
          this.tooltip.show(
            rev,
            clientX,
            clientY,
            this.settings,
            resolvedBounds,
            context,
            targetRect
          );
          return true;
        }
      }
    }

    // No word matched at coordinates
    if (isHover && this.tooltip.getIsOpen() && !this.tooltip.getIsPinned()) {
      this.scheduleHoverHide();
    }
    return false;
  }

  /**
   * Reading View double-click handler
   */
  private handleReadingViewDblClick(event: MouseEvent): void {
    if (!this.settings.enabled) return;
    if (this.settings.triggerMode === "command_only") return;
    if (this.settings.triggerMode === "hover") return;

    const target = event.target as HTMLElement | null;
    if (!target) return;
    if (target.closest(".cm-editor") || target.closest(".ch-dict-tooltip")) {
      return;
    }

    const container = target.closest(
      ".markdown-rendered, .markdown-preview-view"
    );
    if (!(container instanceof HTMLElement)) return;

    const bounds = this.getContentBounds(target, undefined);
    this.handleReadingViewLookup(event.clientX, event.clientY, container, bounds, event, false);
  }

  /**
   * Reading View mousemove handler for hover triggers
   */
  private handleReadingViewMouseMove(event: MouseEvent): void {
    if (!this.settings.enabled) return;
    if (Date.now() - this.lastTouchTimestamp < 900) return;
    const mode = this.settings.triggerMode;
    const isReader = this.settings.readerMode;
    if (mode !== "hover" && mode !== "hover_modifier" && !isReader) return;

    if (mode === "hover_modifier" && !isReader) {
      if (!this.checkModifier(event, this.settings.hoverModifierKey)) {
        this.cancelHoverLookup();
        return;
      }
    }

    // Fast jitter guard before expensive DOM closest() calls
    if (this.lastHoverCoords && this.hoverTimeout !== null) {
      if (Math.hypot(event.clientX - this.lastHoverCoords.x, event.clientY - this.lastHoverCoords.y) < 4) {
        return;
      }
    }

    const target = event.target as HTMLElement | null;
    if (!target) return;
    if (target.closest(".ch-dict-tooltip")) {
      this.cancelHoverLookup();
      this.cancelHoverHide();
      return;
    }
    // Live Preview / Source Mode hover is handled by our CodeMirror DOM handlers.
    // Do not cancel their scheduled lookup from this document-level listener.
    if (target.closest(".cm-editor")) {
      return;
    }

    const container = target.closest(
      ".markdown-rendered, .markdown-preview-view"
    );
    if (!(container instanceof HTMLElement)) {
      this.cancelHoverLookup();
      return;
    }

    this.scheduleHoverLookup(
      event.clientX,
      event.clientY,
      undefined,
      container,
      target
    );
  }

  /**
   * Reading View word lookup implementation
   */
  private handleReadingViewLookup(
    clientX: number,
    clientY: number,
    container: HTMLElement,
    bounds?: ContentBounds,
    event?: MouseEvent,
    isHover: boolean = false,
    isTap: boolean = false
  ): boolean {
    if (!this.dictionary.isReady()) {
      if (!isHover && !isTap) {
        new Notice("Dictionary is still loading, please wait a moment...", 2000);
      }
      return false;
    }

    // If mouse/tap is inside tooltip, do not trigger and cancel hide
    if (this.tooltip.getIsOpen()) {
      const tooltipEl = this.tooltip.getElement();
      const rect = tooltipEl.getBoundingClientRect();
      if (
        clientX >= rect.left &&
        clientX <= rect.right &&
        clientY >= rect.top &&
        clientY <= rect.bottom
      ) {
        this.cancelHoverLookup();
        this.cancelHoverHide();
        return true;
      }
    }

    const resolvedBounds = bounds || this.getContentBounds(container, undefined);

    // 1. Act on Obsidian / browser internal selection if present
    const selection = (container.win || window).getSelection();
    const selectedText = selection ? selection.toString().trim() : "";
    let selTargetRect: TargetRect | undefined = undefined;
    if (selection && !selection.isCollapsed && selection.rangeCount > 0) {
      try {
        const r = selection.getRangeAt(0).getBoundingClientRect();
        if (r.width > 0 && r.height > 0) {
          selTargetRect = {
            left: r.left,
            right: r.right,
            top: r.top,
            bottom: r.bottom,
          };
        }
      } catch {
        // ignore
      }
    }

    if (selectedText && this.dictionary.isChinese(selectedText)) {
      if (!this.verifyPointTarget(clientX, clientY, selTargetRect, isHover, isTap)) {
        return false;
      }

      if (this.tooltip.getIsOpen() && this.tooltip.getCurrentWord() === selectedText) {
        this.cancelHoverHide();
        return true;
      }

      // Check if selectedText is part of a longer idiom/proverb in the surrounding text node
      const parentText = selection?.anchorNode?.textContent || "";
      if (parentText && parentText.length > selectedText.length) {
        const anchorOffset = selection?.anchorOffset || 0;
        const lineMatch = this.dictionary.findWordAtOffset(
          parentText,
          anchorOffset,
          Math.max(this.settings.maxWordLength || 12, 12)
        );
        if (lineMatch && lineMatch.length > Array.from(selectedText).length && lineMatch.word.includes(selectedText)) {
          this.cancelHoverHide();
          this.tooltip.show(
            lineMatch,
            clientX,
            clientY,
            this.settings,
            resolvedBounds,
            undefined,
            selTargetRect
          );
          return true;
        }
      }

      const directEntries = this.dictionary.getOrSynthesize(selectedText);
      if (directEntries && directEntries.length > 0) {
        this.cancelHoverHide();
        this.tooltip.show(
          {
            word: selectedText,
            entries: directEntries,
            length: Array.from(selectedText).length,
          },
          clientX,
          clientY,
          this.settings,
          resolvedBounds,
          undefined,
          selTargetRect
        );
        return true;
      }

      const match = this.dictionary.findLongestMatch(
        selectedText,
        this.settings.maxWordLength || 12
      );
      if (match) {
        this.cancelHoverHide();
        this.tooltip.show(
          {
            word: match.word,
            entries: match.entries,
            length: match.length,
          },
          clientX,
          clientY,
          this.settings,
          resolvedBounds,
          undefined,
          selTargetRect
        );
        return true;
      }
    } else if (selectedText && this.settings.enableReverseLookup) {
      if (!this.verifyPointTarget(clientX, clientY, selTargetRect, isHover, isTap)) {
        return false;
      }
      const rev = this.dictionary.lookupReverse(selectedText, this.settings.reverseLookupLanguage);
      if (rev) {
        this.cancelHoverHide();
        this.tooltip.show(
          rev,
          clientX,
          clientY,
          this.settings,
          resolvedBounds,
          undefined,
          selTargetRect
        );
        return true;
      }
    }

    // Determine caret position from coordinates
    const doc = container.ownerDocument ?? document;
    let range: Range | null = null;
    if ("caretPositionFromPoint" in doc) {
      const pos = (doc as unknown as { caretPositionFromPoint(x: number, y: number): { offsetNode: Node; offset: number } | null }).caretPositionFromPoint(clientX, clientY);
      if (pos?.offsetNode) {
        range = doc.createRange();
        range.setStart(pos.offsetNode, pos.offset);
        range.setEnd(pos.offsetNode, pos.offset);
      }
    } else if ("caretRangeFromPoint" in doc) {
      const docWithRange = doc as unknown as { caretRangeFromPoint(x: number, y: number): Range | null };
      range = docWithRange.caretRangeFromPoint(clientX, clientY);
    }

    if (
      !range ||
      !range.startContainer ||
      range.startContainer.nodeType !== Node.TEXT_NODE
    ) {
      if (isHover && this.tooltip.getIsOpen() && !this.tooltip.getIsPinned()) {
        this.scheduleHoverHide();
      }
      return false;
    }

    const textNode = range.startContainer as Text;
    const offset = range.startOffset;
    const fullText = textNode.textContent || "";

    // If selectCantonesePhrases is enabled, check for Cantonese phrases
    if (this.settings.selectCantonesePhrases) {
      const cantoMatch = this.dictionary.findCantonesePhraseAtOffset(
        fullText,
        offset,
        this.settings.maxWordLength
      );
      if (cantoMatch && cantoMatch.start !== undefined && cantoMatch.end !== undefined) {
        const targetRect = this.getReadingViewTargetRect(textNode, cantoMatch.start, cantoMatch.end);

        if (!this.verifyPointTarget(clientX, clientY, targetRect, isHover, isTap)) {
          return false;
        }

        if (this.tooltip.getIsOpen() && this.tooltip.getCurrentWord() === cantoMatch.word) {
          this.cancelHoverHide();
          return true;
        }

        if (!isTap) {
          try {
            const sel = (textNode.parentElement?.win || window).getSelection();
            if (sel) {
              const wordRange = (textNode.ownerDocument ?? document).createRange();
              wordRange.setStart(textNode, cantoMatch.start);
              wordRange.setEnd(textNode, cantoMatch.end);
              sel.removeAllRanges();
              sel.addRange(wordRange);
            }
            if (event) {
              event.preventDefault();
            }
          } catch {
            // ignore
          }
        }
        const context = this.settings.autoSaveContextSentence
          ? this.extractContextSentence(fullText, offset)
          : undefined;
        this.cancelHoverHide();
        this.tooltip.show(cantoMatch, clientX, clientY, this.settings, resolvedBounds, context, targetRect);
        return true;
      }
    }

    const match = this.dictionary.findWordAtOffset(
      fullText,
      offset,
      this.settings.maxWordLength
    );

    if (match) {
      const wordStart = match.start ?? offset;
      const wordEnd = match.end ?? (offset + match.length);
      const targetRect = this.getReadingViewTargetRect(textNode, wordStart, wordEnd);

      if (!this.verifyPointTarget(clientX, clientY, targetRect, isHover, isTap)) {
        return false;
      }

      if (this.tooltip.getIsOpen() && this.tooltip.getCurrentWord() === match.word) {
        this.cancelHoverHide();
        return true;
      }

      const context = this.settings.autoSaveContextSentence
        ? this.extractContextSentence(fullText, offset)
        : undefined;
      this.cancelHoverHide();
      this.tooltip.show(match, clientX, clientY, this.settings, resolvedBounds, context, targetRect);
      return true;
    } else if (this.settings.enableReverseLookup) {
      const foreignMatch = this.extractForeignWordRangeAtOffset(fullText, offset);
      if (foreignMatch) {
        const targetRect = this.getReadingViewTargetRect(textNode, foreignMatch.start, foreignMatch.end);
        if (!this.verifyPointTarget(clientX, clientY, targetRect, isHover, isTap)) {
          return false;
        }
        const rev = this.dictionary.lookupReverse(foreignMatch.word, this.settings.reverseLookupLanguage);
        if (rev) {
          if (this.tooltip.getIsOpen() && this.tooltip.getCurrentWord() === rev.word) {
            this.cancelHoverHide();
            return true;
          }
          const context = this.settings.autoSaveContextSentence
            ? this.extractContextSentence(fullText, offset)
            : undefined;
          this.cancelHoverHide();
          this.tooltip.show(
            rev,
            clientX,
            clientY,
            this.settings,
            resolvedBounds,
            context,
            targetRect
          );
          return true;
        }
      }
    }

    // No word matched at coordinates
    if (isHover && this.tooltip.getIsOpen() && !this.tooltip.getIsPinned()) {
      this.scheduleHoverHide();
    }
    return false;
  }

  /**
   * Debounced hover scheduler (200ms delay in Reader Mode on desktop mouse hover)
   */
  private scheduleHoverLookup(
    x: number,
    y: number,
    view?: EditorView,
    containerEl?: HTMLElement,
    targetEl?: HTMLElement
  ): void {
    // Jitter guard: avoid resetting timer if cursor only moved < 4px
    if (this.lastHoverCoords && this.hoverTimeout !== null) {
      const dist = Math.hypot(x - this.lastHoverCoords.x, y - this.lastHoverCoords.y);
      if (dist < 4) {
        return;
      }
    }

    this.lastHoverCoords = { x, y };
    this.cancelHoverLookup();
    // Moving toward another word shouldn't let the previous hide timer close the popover
    this.cancelHoverHide();

    const runLookup = () => {
      this.hoverTimeout = null;
      if (!this.lastHoverCoords) return;
      if (!this.settings.enabled || !this.dictionary.isReady()) return;

      const bounds = this.getContentBounds(targetEl, view);

      if (view) {
        if ((view as unknown as { destroyed?: boolean }).destroyed) return;
        this.handleEditorLookup(
          this.lastHoverCoords.x,
          this.lastHoverCoords.y,
          view,
          bounds,
          true
        );
      } else if (containerEl) {
        this.handleReadingViewLookup(
          this.lastHoverCoords.x,
          this.lastHoverCoords.y,
          containerEl,
          bounds,
          undefined,
          true
        );
      }
    };

    const delayMs = this.settings.readerMode
      ? 200
      : Math.max(50, this.settings.hoverDelayMs || 300);

    this.hoverTimeout = window.setTimeout(runLookup, delayMs);
  }

  public scheduleHoverHide(delayMs: number = 250): void {
    if (this.hoverHideTimeout !== null) return;
    this.hoverHideTimeout = window.setTimeout(() => {
      this.hoverHideTimeout = null;
      if (this.tooltip.getIsOpen() && !this.tooltip.getIsPinned()) {
        this.tooltip.hide();
      }
    }, delayMs);
  }

  public cancelHoverHide(): void {
    if (this.hoverHideTimeout !== null) {
      window.clearTimeout(this.hoverHideTimeout);
      this.hoverHideTimeout = null;
    }
  }

  public cancelHoverLookup(): void {
    if (this.hoverTimeout !== null) {
      window.clearTimeout(this.hoverTimeout);
      this.hoverTimeout = null;
    }
  }

  // ==========================================
  // COMMAND IMPLEMENTATIONS (HOTKEYS)
  // ==========================================

  /**
   * Look up word under cursor or selection in active editor
   */
  public lookupAtEditorCursor(editor: Editor): void {
    if (!this.settings.enabled) {
      new Notice("Словарь отключен. Включите его в настройках плагина.");
      return;
    }
    if (!this.dictionary.isReady()) {
      new Notice("Словарь еще загружается, пожалуйста, подождите...", 2000);
      return;
    }

    const win = (typeof activeWindow !== "undefined" && activeWindow) ? activeWindow : window;
    const selection = editor.getSelection().trim();
    let clientX = win.innerWidth / 2;
    let clientY = win.innerHeight / 2;

    const cmEditor = editor as CodeMirrorEditor;
    const cm = cmEditor.cm;
    let targetRect: TargetRect | undefined = undefined;
    if (cm) {
      const head = cm.state.selection.main.head;
      const coords = cm.coordsAtPos(head);
      if (coords) {
        clientX = coords.left;
        clientY = coords.bottom;
        targetRect = {
          left: coords.left,
          right: coords.right,
          top: coords.top,
          bottom: coords.bottom,
        };
      }
    } else if (typeof cmEditor.cursorCoords === "function") {
      const coords = cmEditor.cursorCoords(true, "window");
      if (coords) {
        clientX = coords.left;
        clientY = coords.bottom;
        targetRect = {
          left: coords.left,
          right: coords.right,
          top: coords.top,
          bottom: coords.bottom,
        };
      }
    }

    const bounds = this.getContentBounds(null, cm);

    if (selection && this.dictionary.isChinese(selection)) {
      const directEntries = this.dictionary.getOrSynthesize(selection);
      if (directEntries && directEntries.length > 0) {
        this.tooltip.show(
          { word: selection, entries: directEntries, length: Array.from(selection).length },
          clientX,
          clientY,
          this.settings,
          bounds,
          undefined,
          targetRect
        );
        return;
      }
      const match = this.dictionary.findLongestMatch(selection, this.settings.maxWordLength);
      if (match) {
        this.tooltip.show(
          { word: match.word, entries: match.entries, length: match.length },
          clientX,
          clientY,
          this.settings,
          bounds,
          undefined,
          targetRect
        );
        return;
      }
    } else if (selection && this.settings.enableReverseLookup) {
      const rev = this.dictionary.lookupReverse(selection, this.settings.reverseLookupLanguage);
      if (rev) {
        this.tooltip.show(
          rev,
          clientX,
          clientY,
          this.settings,
          bounds,
          undefined,
          targetRect
        );
        return;
      }
    }

    const cursor = editor.getCursor();
    const lineText = editor.getLine(cursor.line);
    const match = this.dictionary.findWordAtOffset(
      lineText,
      cursor.ch,
      this.settings.maxWordLength
    );

    if (match) {
      if (
        this.settings.selectCantonesePhrases &&
        match.start !== undefined &&
        match.end !== undefined
      ) {
        editor.setSelection(
          { line: cursor.line, ch: match.start },
          { line: cursor.line, ch: match.end }
        );
      }

      const context = this.settings.autoSaveContextSentence
        ? this.extractContextSentence(lineText, cursor.ch)
        : undefined;
      this.tooltip.show(match, clientX, clientY, this.settings, bounds, context, targetRect);
    } else if (this.settings.enableReverseLookup) {
      const foreignWord = this.extractForeignWordAtOffset(lineText, cursor.ch);
      if (foreignWord) {
        const rev = this.dictionary.lookupReverse(foreignWord, this.settings.reverseLookupLanguage);
        if (rev) {
          const context = this.settings.autoSaveContextSentence
            ? this.extractContextSentence(lineText, cursor.ch)
            : undefined;
          this.tooltip.show(
            rev,
            clientX,
            clientY,
            this.settings,
            bounds,
            context,
            targetRect
          );
          return;
        }
      }
      new Notice("Иероглиф не найден под курсором / No Chinese character at cursor", 2000);
    } else {
      new Notice("Иероглиф не найден под курсором / No Chinese character at cursor", 2000);
    }
  }

  /**
   * Look up selected text in Reading View
   */
  public lookupAtReadingView(): void {
    const win = (typeof activeWindow !== "undefined" && activeWindow) ? activeWindow : window;
    const selection = win.getSelection();
    const selectedText = selection ? selection.toString().trim() : "";
    if (!selectedText) {
      new Notice("Выделите слово для поиска / Select word to look up", 2000);
      return;
    }

    if (this.dictionary.isChinese(selectedText)) {
      const directEntries = this.dictionary.getOrSynthesize(selectedText);
      if (directEntries && directEntries.length > 0) {
        let clientX = win.innerWidth / 2;
        let clientY = win.innerHeight / 2;

        if (selection && selection.rangeCount > 0) {
          const rect = selection.getRangeAt(0).getBoundingClientRect();
          clientX = rect.left + rect.width / 2;
          clientY = rect.bottom;
        }

        const bounds = this.getContentBounds(null, undefined);

        this.tooltip.show(
          { word: selectedText, entries: directEntries, length: Array.from(selectedText).length },
          clientX,
          clientY,
          this.settings,
          bounds
        );
      } else {
        new Notice(`Слово '${selectedText}' не найдено в словаре`, 2000);
      }
    } else if (this.settings.enableReverseLookup) {
      const rev = this.dictionary.lookupReverse(selectedText, this.settings.reverseLookupLanguage);
      if (rev) {
        let clientX = win.innerWidth / 2;
        let clientY = win.innerHeight / 2;

        if (selection && selection.rangeCount > 0) {
          const rect = selection.getRangeAt(0).getBoundingClientRect();
          clientX = rect.left + rect.width / 2;
          clientY = rect.bottom;
        }

        const bounds = this.getContentBounds(null, undefined);

        this.tooltip.show(
          rev,
          clientX,
          clientY,
          this.settings,
          bounds
        );
      } else {
        new Notice(`Перевод для '${selectedText}' не найден`, 2000);
      }
    } else {
      new Notice("Выделите китайское слово для поиска / Select Chinese word to look up", 2000);
    }
  }

  /**
   * Resolves the currently active Chinese word & match (open popover -> selection -> cursor word)
   */
  private resolveActiveWordContext(): {
    word: string;
    match?: MatchResult;
    contextSentence?: string;
  } | null {
    if (this.tooltip.getIsOpen() && this.tooltip.getCurrentMatch()) {
      const m = this.tooltip.getCurrentMatch()!;
      return {
        word: m.word,
        match: m,
        contextSentence: this.tooltip.getCurrentContextSentence(),
      };
    }

    const activeView = this.app.workspace.getActiveViewOfType(MarkdownView);
    if (!activeView?.editor) return null;

    const editor = activeView.editor;
    const cursor = editor.getCursor();
    const lineText = editor.getLine(cursor.line);
    const contextSentence = this.settings.autoSaveContextSentence
      ? this.extractContextSentence(lineText, cursor.ch)
      : undefined;

    const selection = editor.getSelection().trim();
    if (selection && this.dictionary.isChinese(selection)) {
      // Synthesize compound/phrase entries so star, notes and copy work for any selection
      const entries = this.dictionary.getOrSynthesize(selection);
      const match: MatchResult | undefined =
        entries && entries.length > 0
          ? { word: selection, entries, length: Array.from(selection).length }
          : undefined;
      return { word: selection, match, contextSentence: contextSentence ?? lineText };
    }

    const match = this.dictionary.findWordAtOffset(lineText, cursor.ch, this.settings.maxWordLength);
    if (match) {
      return { word: match.word, match, contextSentence: contextSentence ?? lineText };
    }

    return null;
  }

  /**
   * Toggles Reader Mode and updates status bar & fonts immediately
   */
  public async toggleReaderMode(): Promise<void> {
    this.settings.readerMode = !this.settings.readerMode;
    await this.saveSettings();
    this.updateReaderStatusBar();
    this.applyCurrentFont();
    new Notice(
      `Режим быстрого чтения: ${this.settings.readerMode ? "ВКЛ (ON) 🏮" : "ВЫКЛ (OFF)"}`
    );
  }

  /**
   * Pronounce currently active or selected word
   */
  public pronounceActiveWord(): void {
    const ctx = this.resolveActiveWordContext();
    if (ctx?.word) {
      this.tooltip.playSpeech(ctx.word, this.settings);
      if (!this.tooltip.getIsOpen()) {
        new Notice(`Озвучивание: ${ctx.word}`);
      }
      return;
    }
    new Notice("Нет слова для озвучивания / No active word to pronounce");
  }

  /**
   * Copy currently active word and definition to clipboard
   */
  public copyActiveWord(): void {
    if (this.tooltip.getIsOpen() && this.tooltip.getCurrentMatch()) {
      this.tooltip.copyCurrentEntry(this.settings);
      return;
    }
    const ctx = this.resolveActiveWordContext();
    if (ctx?.match) {
      this.tooltip.copyEntryDirect(ctx.match, this.settings);
      return;
    }
    new Notice("Нет слова для копирования / No active word to copy");
  }

  /**
   * Creates atomic Zettelkasten note for active word
   */
  public async createActiveWordNote(): Promise<void> {
    const ctx = this.resolveActiveWordContext();
    if (!ctx?.word) {
      new Notice("Нет активного слова для создания заметки.");
      return;
    }

    const match =
      ctx.match ||
      this.dictionary.getExact(ctx.word) || {
        word: ctx.word,
        entries: [{
          simplified: ctx.word,
          traditional: ctx.word,
          pinyin: "",
          definitions: [],
        }],
        length: Array.from(ctx.word).length,
      };

    await createWordNote(this.app, match, ctx.contextSentence, {
      folderPath: this.settings.wordNotesFolder || "Chinese/Words",
      openAfterCreation: true,
    });
  }

  /**
   * Instant toggle between Cantonese and Mandarin
   */
  public async switchDialect(): Promise<void> {
    if (this.settings.dialect === "cantonese") {
      this.settings.dialect = "mandarin";
    } else {
      this.settings.dialect = "cantonese";
    }
    await this.saveSettings();

    const label =
      this.settings.dialect === "cantonese"
        ? "Гуандунхуа / Кантонский (廣東話)"
        : "Путунхуа / Мандарин (普通话)";
    new Notice(`Диалект озвучки: ${label}`);

    if (this.tooltip.getIsOpen()) {
      this.tooltip.refresh(this.settings);
    }
  }

  /**
   * Cycle phonetic display mode (Both -> Pinyin -> Jyutping -> Auto)
   */
  public async cyclePhoneticDisplay(): Promise<void> {
    const modes: PhoneticDisplay[] = [
      "both",
      "pinyin",
      "jyutping",
      "dialect_auto",
    ];
    const names: Record<PhoneticDisplay, string> = {
      both: "И пиньинь, и ютпинг (Pinyin / Jyutping)",
      pinyin: "Только пиньинь (Pinyin only)",
      jyutping: "Только ютпинг (Jyutping only)",
      dialect_auto: "Авто по диалекту (Auto by Dialect)",
    };
    const currentIndex = modes.indexOf(this.settings.phoneticDisplay);
    const nextMode = modes[(currentIndex + 1) % modes.length];
    this.settings.phoneticDisplay = nextMode;
    await this.saveSettings();

    new Notice(`Отображение фонетики: ${names[nextMode]}`);

    if (this.tooltip.getIsOpen()) {
      this.tooltip.refresh(this.settings);
    }
  }

  /**
   * Opens or reveals the Chinese Vocabulary View in the right sidebar
   */
  public async activateVocabularyView(): Promise<void> {
    const { workspace } = this.app;
    let leaf = workspace.getLeavesOfType(VIEW_TYPE_CHINESE_VOCABULARY)[0];

    if (!leaf) {
      const rightLeaf = workspace.getRightLeaf(false);
      if (rightLeaf) {
        await rightLeaf.setViewState({
          type: VIEW_TYPE_CHINESE_VOCABULARY,
          active: true,
        });
        leaf = rightLeaf;
      }
    }

    if (leaf) {
      workspace.setActiveLeaf(leaf, { focus: true });
      if (leaf.view instanceof ChineseVocabularyView) {
        leaf.view.render();
      }
    }
  }

  /**
   * Refreshes any open vocabulary view tabs in real time
   */
  public refreshVocabularyViews(): void {
    const leaves = this.app.workspace.getLeavesOfType(VIEW_TYPE_CHINESE_VOCABULARY);
    for (const leaf of leaves) {
      if (leaf.view instanceof ChineseVocabularyView) {
        leaf.view.render();
      }
    }
  }

  /**
   * Refreshes open vocabulary views only when the Recent History tab is active.
   * Called on every lookup to avoid re-rendering the saved-words sidebar needlessly.
   */
  public refreshVocabularyHistoryViews(): void {
    const leaves = this.app.workspace.getLeavesOfType(VIEW_TYPE_CHINESE_VOCABULARY);
    for (const leaf of leaves) {
      if (leaf.view instanceof ChineseVocabularyView) {
        leaf.view.refreshHistoryTab();
      }
    }
  }

  /**
   * Extracts the full sentence surrounding the given character offset
   */
  public extractContextSentence(text: string, offset: number): string {
    if (!text) return "";
    const delimiters = /[。！？!?;\n]/;

    let start = 0;
    for (let i = offset - 1; i >= 0; i--) {
      if (delimiters.test(text[i])) {
        start = i + 1;
        break;
      }
    }

    let end = text.length;
    for (let i = offset; i < text.length; i++) {
      if (delimiters.test(text[i])) {
        end = i + 1;
        break;
      }
    }

    const sentence = text.substring(start, end).trim();
    return sentence.length > 0 ? sentence : text.trim();
  }

  /**
   * Checks if cursor coordinates are strictly over the target word bounding box (2px subpixel tolerance)
   */
  private isPointOverTargetRect(
    clientX: number,
    clientY: number,
    rect?: TargetRect,
    margin: number = 2
  ): boolean {
    if (!rect) return true;
    return (
      clientX >= rect.left - margin &&
      clientX <= rect.right + margin &&
      clientY >= rect.top - margin &&
      clientY <= rect.bottom + margin
    );
  }

  /**
   * Extracts a foreign word and its [start, end] range at the specified character offset
   */
  public extractForeignWordRangeAtOffset(
    text: string,
    offset: number
  ): { word: string; start: number; end: number } | null {
    if (!text || offset < 0 || offset > text.length) return null;
    const isWordChar = (c: string) => /[\p{L}\p{N}'\-_]/u.test(c);
    let idx = offset;
    if (idx >= text.length || !isWordChar(text[idx])) {
      if (idx > 0 && isWordChar(text[idx - 1])) {
        idx = idx - 1;
      } else {
        return null;
      }
    }
    let start = idx;
    while (start > 0 && isWordChar(text[start - 1])) start--;
    let end = idx;
    while (end < text.length && isWordChar(text[end])) end++;
    const word = text.slice(start, end).replace(/^['\-_]+|['\-_]+$/g, "").trim();
    if (!word || this.dictionary.isChinese(word)) return null;
    return { word, start, end };
  }

  /**
   * Extracts a foreign word (English, Russian, etc.) at the specified character offset
   */
  public extractForeignWordAtOffset(text: string, offset: number): string | null {
    return this.extractForeignWordRangeAtOffset(text, offset)?.word || null;
  }

  /**
   * Toggle starring of active word (under popover or under cursor)
   */
  public async toggleStarActiveWord(): Promise<void> {
    const ctx = this.resolveActiveWordContext();
    if (ctx?.match) {
      await this.vocabulary.toggleWord(ctx.match, ctx.contextSentence);
      if (this.tooltip.getIsOpen()) {
        this.tooltip.refresh(this.settings);
      }
      this.refreshVocabularyViews();
      return;
    }
    new Notice("Нет слова для добавления в словарик / No active word to star");
  }

  /**
   * Renders Reader Mode controls inside the target bar (desktop status bar or mobile floating dock)
   */
  private renderReaderControls(containerEl: HTMLElement): void {
    containerEl.empty();
    const isReader = this.settings.readerMode;
    containerEl.toggleClass("ch-dict-status-reader-active", isReader);

    const iconBtn = containerEl.createEl("button", {
      cls: isReader ? "ch-reader-sb-icon is-active" : "ch-reader-sb-icon",
      text: "🏮",
      attr: {
        type: "button",
        "aria-label": isReader ? "Выключить режим чтения" : "Включить режим чтения",
        title: isReader
          ? "Режим чтения ВКЛ. Нажмите, чтобы выключить."
          : "Режим чтения ВЫКЛ. Нажмите, чтобы включить.",
      },
    });
    iconBtn.addEventListener("click", (e) => {
      e.stopPropagation();
      void this.toggleReaderMode();
    });

    if (!isReader) {
      return;
    }

    const decBtn = containerEl.createEl("button", {
      cls: "ch-reader-sb-btn",
      text: "A−",
      attr: { type: "button", title: "Уменьшить размер китайских иероглифов" },
    });
    decBtn.addEventListener("click", (e) => {
      e.stopPropagation();
      void this.adjustReaderFontScale(-10);
    });

    const scale = Math.min(220, Math.max(80, Math.round(this.settings.readerModeFontScale ?? 100)));
    const scaleBtn = containerEl.createEl("button", {
      cls: "ch-reader-sb-scale",
      text: `${scale}%`,
      attr: { type: "button", title: "Сбросить размер китайского шрифта (100%)" },
    });
    scaleBtn.addEventListener("click", (e) => {
      e.stopPropagation();
      void this.adjustReaderFontScale("reset");
    });

    const incBtn = containerEl.createEl("button", {
      cls: "ch-reader-sb-btn",
      text: "A+",
      attr: { type: "button", title: "Увеличить размер китайских иероглифов" },
    });
    incBtn.addEventListener("click", (e) => {
      e.stopPropagation();
      void this.adjustReaderFontScale(10);
    });

    const activePreset: ChineseFontPreset = this.settings.readerModeFontFamily || "default";
    const fontLabel =
      activePreset === "custom" && this.settings.readerModeCustomFont?.trim()
        ? this.settings.readerModeCustomFont.trim()
        : CHINESE_FONT_SHORT_LABELS[activePreset] || "Обычный";

    const fontBtn = containerEl.createEl("button", {
      cls: "ch-reader-sb-font",
      text: `${fontLabel} ▾`,
      attr: { type: "button", title: "Выбрать вид китайского шрифта для режима чтения" },
    });
    fontBtn.addEventListener("click", (e) => {
      e.stopPropagation();
      const menu = new Menu();
      for (const item of CHINESE_FONT_MENU_ITEMS) {
        menu.addItem((mi) => {
          const title =
            item.id === "custom" && this.settings.readerModeCustomFont?.trim()
              ? `${item.label} (${this.settings.readerModeCustomFont.trim()})`
              : item.label;
          mi.setTitle(title)
            .setChecked(activePreset === item.id)
            .onClick(() => {
              void this.setReaderFontPreset(item.id);
            });
        });
      }
      menu.showAtMouseEvent(e);
    });
  }

  /**
   * Updates Reader Mode corner controls on Desktop Status Bar and Mobile/Tablet Floating Dock
   */
  public updateReaderStatusBar(): void {
    if (this.readerStatusBarItem) {
      this.readerStatusBarItem.removeClass("ch-reader-status-hidden");
      this.renderReaderControls(this.readerStatusBarItem);
    }

    if (this.readerMobileDockEl) {
      const hasMarkdownNote = Boolean(this.app.workspace.getActiveViewOfType(MarkdownView));
      this.readerMobileDockEl.toggleClass("is-hidden", !hasMarkdownNote);
      if (hasMarkdownNote) {
        this.renderReaderControls(this.readerMobileDockEl);
      } else {
        this.readerMobileDockEl.empty();
      }
    }
  }

  private async adjustReaderFontScale(deltaOrReset: number | "reset"): Promise<void> {
    const current = this.settings.readerModeFontScale ?? 100;
    const next =
      deltaOrReset === "reset"
        ? 100
        : Math.min(220, Math.max(80, Math.round(current + deltaOrReset)));
    if (next === current) return;
    this.settings.readerModeFontScale = next;
    await this.saveSettings();
    this.updateReaderStatusBar();
    this.applyCurrentFont();
  }

  private async setReaderFontPreset(preset: ChineseFontPreset): Promise<void> {
    this.settings.readerModeFontFamily = preset;
    await this.saveSettings();
    this.updateReaderStatusBar();
    this.applyCurrentFont();
  }

  /**
   * Annotates Chinese text with HTML <ruby> tags: <ruby>汉<rt>hàn</rt></ruby>
   */
  public convertTextToRuby(
    text: string,
    dialect: "pinyin" | "jyutping" = "pinyin"
  ): string {
    if (!text) return "";
    let result = "";
    let i = 0;
    const chars = Array.from(text);

    while (i < chars.length) {
      const char = chars[i];
      if (HAN_CHAR_RE.test(char)) {
        // Try matching words up to 4 characters first for correct multi-character polyphonic readings
        let matchedLen = 1;
        let pinyinStr = "";
        let jyutpingStr = "";

        for (let l = Math.min(4, chars.length - i); l >= 1; l--) {
          const subWord = chars.slice(i, i + l).join("");
          const entries = this.dictionary.get(subWord);
          if (entries && entries.length > 0) {
            matchedLen = l;
            pinyinStr = entries[0].pinyin;
            jyutpingStr = entries[0].jyutping || "";
            break;
          }
        }

        const matchedChars = chars.slice(i, i + matchedLen);
        if (dialect === "jyutping" && jyutpingStr) {
          const jpTones = jyutpingStr.split(/\s+/).filter(Boolean);
          if (jpTones.length === matchedLen) {
            for (let c = 0; c < matchedLen; c++) {
              result += `<ruby>${matchedChars[c]}<rt>${jpTones[c]}</rt></ruby>`;
            }
          } else {
            result += `<ruby>${matchedChars.join("")}<rt>${jyutpingStr}</rt></ruby>`;
          }
        } else if (pinyinStr) {
          const pinyinParts = pinyinStr
            .split(/\s+/)
            .filter(Boolean)
            .map((p) => formatPinyin(p, true));
          if (pinyinParts.length === matchedLen) {
            for (let c = 0; c < matchedLen; c++) {
              result += `<ruby>${matchedChars[c]}<rt>${pinyinParts[c]}</rt></ruby>`;
            }
          } else {
            const formatted = formatPinyin(pinyinStr, true);
            result += `<ruby>${matchedChars.join("")}<rt>${formatted}</rt></ruby>`;
          }
        } else {
          result += char;
        }

        i += matchedLen;
      } else {
        result += char;
        i++;
      }
    }

    return result;
  }

  public shouldWrapEditorHanzi(): boolean {
    if (this.settings.chineseFontScope === "entire_editor" && this.hasActiveEditorHanziFont()) {
      return true;
    }
    if (
      this.settings.readerMode &&
      (this.hasActiveEditorHanziFont() || (this.settings.readerModeFontScale ?? 100) !== 100)
    ) {
      return true;
    }
    return false;
  }

  public hasActiveEditorHanziFont(): boolean {
    const useReaderFont =
      this.settings.readerMode &&
      this.settings.readerModeFontFamily &&
      this.settings.readerModeFontFamily !== "default";
    const preset = useReaderFont
      ? this.settings.readerModeFontFamily
      : this.settings.chineseFontFamily;
    return Boolean(preset && preset !== "default");
  }

  /**
   * Applies the active Chinese font preset and Reader Mode scale to the workspace DOM,
   * restoring the normal font and scale automatically when Reader Mode is turned off.
   */
  public applyCurrentFont(): void {
    const useReaderFont =
      this.settings.readerMode &&
      this.settings.readerModeFontFamily &&
      this.settings.readerModeFontFamily !== "default";

    const preset = useReaderFont
      ? this.settings.readerModeFontFamily
      : this.settings.chineseFontFamily;
    const customFont = useReaderFont
      ? this.settings.readerModeCustomFont
      : this.settings.customChineseFont;

    applyChineseFontToDOM(
      preset,
      this.settings.chineseFontScope,
      customFont,
      this.settings.readerMode,
      this.settings.readerModeFontScale ?? 100
    );

    if (this.tooltip?.getIsOpen()) {
      this.tooltip.refresh(this.settings);
    }

    // Re-configuring CodeMirror and re-rendering Reading View is expensive.
    // It is only required when the Hanzi wrapping state actually changes
    // (not when only the font size / family CSS variables are updated).
    const wrap = this.shouldWrapEditorHanzi();
    if (this.lastHanziWrapState === wrap) return;
    this.lastHanziWrapState = wrap;

    this.app.workspace.updateOptions();

    if (wrap) {
      const activeView = this.app.workspace.getActiveViewOfType(MarkdownView);
      if (activeView?.getMode() === "preview") {
        (activeView as unknown as { previewMode?: { rerender?: (force?: boolean) => void } })
          .previewMode?.rerender?.(true);
      }
    }
  }
}
