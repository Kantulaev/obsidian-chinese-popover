import { App, Modal, requestUrl } from "obsidian";
import { convertToSimplified } from "./converter.ts";
import { t, tf } from "./i18n/index.ts";

interface HanziData {
  strokes: string[];
  medians?: number[][][];
}

export class StrokeOrderModal extends Modal {
  private static charCache: Map<string, HanziData> = new Map();
  private word: string;
  private currentCharIndex: number = 0;
  private hanziData: HanziData | null = null;
  private currentStrokeStep: number = 0;
  private isAnimating: boolean = false;
  private animationTimer: number | null = null;
  private loadToken: number = 0;

  constructor(app: App, word: string) {
    super(app);
    // Filter out non-Chinese characters
    const chars = Array.from(word).filter((c) => /\p{Script=Han}/u.test(c));
    this.word = chars.length > 0 ? chars.join("") : word;
  }

  override onOpen(): void {
    const { contentEl } = this;
    contentEl.empty();
    contentEl.addClass("ch-dict-stroke-modal");

    this.render();
    void this.loadCharData(this.getCurrChar());
  }

  override onClose(): void {
    this.loadToken++;
    this.stopAnimation();
    this.contentEl.empty();
  }

  private getCurrChar(): string {
    const chars = Array.from(this.word);
    return chars[this.currentCharIndex] || chars[0] || "字";
  }

  private async loadCharData(char: string): Promise<void> {
    const token = ++this.loadToken;
    this.stopAnimation();
    this.hanziData = null;
    this.currentStrokeStep = 0;

    const canvas = this.contentEl.querySelector(".ch-dict-stroke-canvas");
    if (canvas) {
      canvas.empty();
      canvas.createDiv({ cls: "ch-dict-stroke-loading", text: tf("stroke.loading", { char }) });
    }

    if (StrokeOrderModal.charCache.has(char)) {
      this.hanziData = StrokeOrderModal.charCache.get(char)!;
      this.currentStrokeStep = this.hanziData.strokes.length;
      this.renderSvg();
      return;
    }

    try {
      let data: HanziData | null = null;
      try {
        const url = `https://cdn.jsdelivr.net/npm/hanzi-writer-data@2.0/${encodeURIComponent(char)}.json`;
        const res = await requestUrl({ url });
        const resJson = res.json as { strokes?: string[] } | null;
        if (res.status === 200 && Array.isArray(resJson?.strokes)) {
          data = res.json as HanziData;
        }
      } catch {
        // Try simplified character fallback if traditional was not found
        const simp = convertToSimplified(char);
        if (simp && simp !== char) {
          const fallbackUrl = `https://cdn.jsdelivr.net/npm/hanzi-writer-data@2.0/${encodeURIComponent(simp)}.json`;
          const resFallback = await requestUrl({ url: fallbackUrl });
          const fallbackJson = resFallback.json as { strokes?: string[] } | null;
          if (resFallback.status === 200 && Array.isArray(fallbackJson?.strokes)) {
            data = resFallback.json as HanziData;
          }
        }
      }

      if (!data) throw new Error("Character data not found");
      if (token !== this.loadToken) return;

      StrokeOrderModal.charCache.set(char, data);
      this.hanziData = data;
      this.currentStrokeStep = data.strokes.length; // initial: show complete
      this.renderSvg();
    } catch {
      if (token !== this.loadToken) return;
      // Fallback: Offline / Static calligraphy view
      this.renderFallback(char);
    }
  }

  private render(): void {
    const { contentEl } = this;
    contentEl.empty();

    // 1. Header with character switcher tabs
    const header = contentEl.createDiv({ cls: "ch-dict-stroke-header" });
    const chars = Array.from(this.word);

    if (chars.length > 1) {
      const charTabs = header.createDiv({ cls: "ch-dict-stroke-tabs" });
      chars.forEach((c, idx) => {
        const tab = charTabs.createEl("button", {
          cls: `ch-dict-stroke-tab ${idx === this.currentCharIndex ? "active" : ""}`,
          text: c,
        });
        tab.onclick = () => {
          this.currentCharIndex = idx;
          this.render();
          void this.loadCharData(c);
        };
      });
    } else {
      header.createEl("h3", { text: tf("stroke.title", { char: this.getCurrChar() }) });
    }

    // 2. Main Calligraphy Grid (米字格 Mizige)
    contentEl.createDiv({ cls: "ch-dict-stroke-canvas" });

    // 3. Control Buttons (Play, Step Back, Step Forward, Reset)
    const controls = contentEl.createDiv({ cls: "ch-dict-stroke-controls" });

    const playBtn = controls.createEl("button", {
      cls: "mod-cta",
      text: t("stroke.animate"),
    });
    playBtn.onclick = () => this.toggleAnimation(playBtn);

    const prevBtn = controls.createEl("button", { text: t("stroke.step_back") });
    prevBtn.onclick = () => {
      this.stopAnimation();
      if (this.currentStrokeStep > 0) {
        this.currentStrokeStep--;
        this.renderSvg();
      }
    };

    const nextBtn = controls.createEl("button", { text: t("stroke.step_forward") });
    nextBtn.onclick = () => {
      this.stopAnimation();
      if (this.hanziData && this.currentStrokeStep < this.hanziData.strokes.length) {
        this.currentStrokeStep++;
        this.renderSvg();
      }
    };

    const resetBtn = controls.createEl("button", { text: t("stroke.show_all") });
    resetBtn.onclick = () => {
      this.stopAnimation();
      if (this.hanziData) {
        this.currentStrokeStep = this.hanziData.strokes.length;
        this.renderSvg();
      }
    };
  }

  private renderSvg(): void {
    const canvas = this.contentEl.querySelector(".ch-dict-stroke-canvas");
    if (!canvas || !this.hanziData) return;
    canvas.empty();

    // Create SVG element with Mizige background using Obsidian's createSvg helper
    const totalStrokes = this.hanziData.strokes.length;
    const canvasEl = canvas as HTMLElement;
    const svg = canvasEl.createSvg("svg", {
      cls: "ch-dict-stroke-svg",
      attr: { viewBox: "0 0 1024 1024" },
    });

    // Background calligraphic lines (米字格)
    const gridG = svg.createSvg("g", {
      cls: "ch-dict-stroke-grid",
      attr: {
        fill: "none",
        stroke: "currentColor",
        "stroke-width": "6",
        "stroke-dasharray": "16,16",
        opacity: "0.22",
      },
    });

    const lines = [
      "M 0 512 L 1024 512", // Horizontal center
      "M 512 0 L 512 1024", // Vertical center
      "M 0 0 L 1024 1024",   // Diagonal 1
      "M 1024 0 L 0 1024",   // Diagonal 2
    ];
    lines.forEach((d) => {
      gridG.createSvg("path", { attr: { d } });
    });

    // Group for character strokes (Hanzi Writer uses inverted Y-axis 1024 coordinate system)
    const charG = svg.createSvg("g", {
      attr: { transform: "scale(1, -1) translate(0, -900)" },
    });

    // Render strokes up to currentStrokeStep
    const visibleCount = Math.min(this.currentStrokeStep, totalStrokes);

    // 1. Ghost outlines layer (all strokes rendered faint in background)
    const ghostG = charG.createSvg("g", { cls: "ch-dict-stroke-ghost-layer" });
    for (let i = 0; i < totalStrokes; i++) {
      const strokeD = this.hanziData.strokes[i];
      ghostG.createSvg("path", {
        cls: "ch-dict-stroke-ghost",
        attr: { d: strokeD },
      });
    }

    // 2. Drawn strokes layer (solid text color + active accent stroke)
    const drawnG = charG.createSvg("g", { cls: "ch-dict-stroke-drawn-layer" });
    for (let i = 0; i < visibleCount; i++) {
      const strokeD = this.hanziData.strokes[i];
      const cls = (i === visibleCount - 1 && this.isAnimating)
        ? "ch-dict-stroke-active"
        : "ch-dict-stroke-drawn";
      drawnG.createSvg("path", {
        cls,
        attr: { d: strokeD },
      });
    }

    // Counter badge (e.g. "Черта 4 из 7")
    const counter = canvas.createDiv({ cls: "ch-dict-stroke-counter" });
    counter.setText(tf("stroke.count", { current: visibleCount, total: totalStrokes }));
  }

  private renderFallback(char: string): void {
    const canvas = this.contentEl.querySelector(".ch-dict-stroke-canvas");
    if (!canvas) return;
    canvas.empty();

    const box = canvas.createDiv({ cls: "ch-dict-stroke-fallback-box" });
    box.createDiv({ cls: "ch-dict-stroke-fallback-char", text: char });
    box.createDiv({
      cls: "ch-dict-stroke-fallback-note",
      text: t("stroke.standard"),
    });
  }

  private toggleAnimation(btn: HTMLButtonElement): void {
    if (this.isAnimating) {
      this.stopAnimation();
      btn.setText(t("stroke.animate"));
    } else {
      this.startAnimation(btn);
    }
  }

  private startAnimation(btn: HTMLButtonElement): void {
    if (!this.hanziData) return;
    this.stopAnimation();
    this.isAnimating = true;
    this.currentStrokeStep = 0;
    btn.setText(t("stroke.pause"));

    const total = this.hanziData.strokes.length;
    const step = () => {
      if (this.currentStrokeStep < total) {
        this.currentStrokeStep++;
        this.renderSvg();
        this.animationTimer = window.setTimeout(step, 450);
      } else {
        this.stopAnimation();
        this.renderSvg();
        btn.setText(t("stroke.animate"));
      }
    };
    step();
  }

  private stopAnimation(): void {
    this.isAnimating = false;
    if (this.animationTimer !== null) {
      window.clearTimeout(this.animationTimer);
      this.animationTimer = null;
    }
  }
}
