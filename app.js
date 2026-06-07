import { parseGIF, decompressFrames } from './vendor/gifuct-js.js';
import { Muxer, ArrayBufferTarget } from './vendor/webm-muxer.js';
import { GIFEncoder, quantize, applyPalette } from './vendor/gifenc.js';

const MONO_FONT = '"Courier New", Courier, monospace';

const CHARSETS = {
  standard: { chars: ' .:-=+*#%@', font: MONO_FONT },
  detailed: { chars: ' .\'`^",:;Il!i><~+_-?][}{1)(|/tfjrxnuvczXYUJCLQ0OZmwqpdbkhao*#MW&8%B@$', font: MONO_FONT },
  blocks:   { chars: ' ░▒▓█', font: MONO_FONT },
  simple:   { chars: ' .*#@', font: MONO_FONT },
};

// Measure actual character aspect ratio for a given font
function measureCharAspect(font, sampleChar = '@') {
  const c = document.createElement('canvas');
  const ctx = c.getContext('2d');
  ctx.font = `100px ${font}`;
  return ctx.measureText(sampleChar).width / 100;
}

let CHAR_ASPECTS = {};

function measureAllAspects() {
  for (const [key, { chars, font }] of Object.entries(CHARSETS)) {
    const sample = chars.trim().charAt(Math.floor(chars.trim().length / 2));
    CHAR_ASPECTS[key] = measureCharAspect(font, sample);
  }
}

// Measure immediately for system fonts, re-measure when web fonts load
measureAllAspects();
document.fonts?.ready?.then(() => measureAllAspects());

// ── Settings ──

class Settings {
  static STORAGE_KEY = 'asciifier-settings';
  static CONTROLS = [
    'resolution-input', 'charset-input', 'brightness-input',
    'invert-input', 'color-mode-input', 'fps-input', 'rain-speed-input', 'rain-detail-input',
  ];

  constructor(onChange) {
    this.onChange = onChange;
    this.restore();
    this.wireControls();
  }

  all(cls) { return [...document.querySelectorAll('.' + cls)]; }

  get(cls) {
    const el = document.querySelector('.' + cls);
    if (!el) return null;
    return el.type === 'checkbox' ? el.checked : el.value;
  }

  get cellSize() { return 18 - parseInt(this.get('resolution-input')); }
  get charsetKey() { return this.get('charset-input'); }
  get charset() { return CHARSETS[this.charsetKey].chars; }
  get charsetFont() { return CHARSETS[this.charsetKey].font; }
  get charAspect() { return CHAR_ASPECTS[this.charsetKey]; }
  get brightness() { return parseInt(this.get('brightness-input')); }
  get invert() { return this.get('invert-input'); }
  get colorMode() { return this.get('color-mode-input'); }
  get fps() { return parseInt(this.get('fps-input')); }
  get rainSpeed() { return parseInt(this.get('rain-speed-input') || '50'); }
  get rainDetail() { return parseInt(this.get('rain-detail-input') || '16'); }

  save(extra = {}) {
    const data = {};
    Settings.CONTROLS.forEach(cls => {
      const el = document.querySelector('.' + cls);
      if (el) data[cls] = el.type === 'checkbox' ? el.checked : el.value;
    });
    Object.assign(data, extra);
    try { localStorage.setItem(Settings.STORAGE_KEY, JSON.stringify(data)); } catch {}
  }

  restore() {
    let data;
    try { data = JSON.parse(localStorage.getItem(Settings.STORAGE_KEY)); } catch {}

    if (data) {
      Settings.CONTROLS.forEach(cls => {
        if (!(cls in data)) return;
        this.all(cls).forEach(el => {
          if (el.type === 'checkbox') el.checked = data[cls];
          else el.value = data[cls];
        });
      });

      this.all('resolution-val').forEach(el => el.textContent = data['resolution-input'] ?? '14');
      this.all('brightness-val').forEach(el => el.textContent = data['brightness-input'] ?? '0');
      this.all('fps-val').forEach(el => el.textContent = data['fps-input'] ?? '15');
      this.all('rain-speed-val').forEach(el => el.textContent = data['rain-speed-input'] ?? '50');
    }

    this.savedRainMode = data?.['rain-mode'] ?? false;
    this.savedPreRain = data?.['pre-rain'] ?? null;

  }

  closeMobileDrawer() {
    const footer = document.getElementById('mobile-footer');
    if (footer?.classList.contains('open')) {
      footer.classList.remove('open');
    }
  }

  wireControls() {
    let closeTimer = null;
    const scheduleClose = (immediate) => {
      clearTimeout(closeTimer);
      if (immediate) {
        this.closeMobileDrawer();
      } else {
        // Debounce for range sliders — close 600ms after last input
        closeTimer = setTimeout(() => this.closeMobileDrawer(), 600);
      }
    };

    const sync = (cls, event, handler) => {
      this.all(cls).forEach(el => {
        el.addEventListener(event, () => {
          const val = el.type === 'checkbox' ? el.checked : el.value;
          this.all(cls).forEach(o => {
            if (o !== el) {
              if (o.type === 'checkbox') o.checked = val;
              else o.value = val;
            }
          });
          handler(val);
          this.save();
          scheduleClose(event === 'change');
        });
      });
    };

    sync('resolution-input', 'input', v => {
      this.all('resolution-val').forEach(el => el.textContent = v);
      this.onChange('resolution');
    });
    sync('charset-input', 'change', () => this.onChange('charset'));
    sync('brightness-input', 'input', v => {
      this.all('brightness-val').forEach(el => el.textContent = v);
      this.onChange('brightness');
    });
    sync('invert-input', 'change', () => this.onChange('invert'));
    sync('color-mode-input', 'change', () => this.onChange('colorMode'));
    sync('fps-input', 'input', v => {
      this.all('fps-val').forEach(el => el.textContent = v);
      this.onChange('fps');
    });
    sync('rain-speed-input', 'input', v => {
      this.all('rain-speed-val').forEach(el => el.textContent = v);
      this.onChange('rainSpeed');
    });
    sync('rain-detail-input', 'change', () => this.onChange('rainDetail'));
  }

  setAllDisabled(disabled) {
    Settings.CONTROLS.forEach(cls => this.all(cls).forEach(el => el.disabled = disabled));
  }
}

// ── AsciiRenderer ──

class AsciiRenderer {
  constructor(viewport) {
    this.viewport = viewport;
  }

  getLayout(srcWidth, srcHeight, cellSize, charAspect, vpWidth, vpHeight) {
    let cols = Math.round(srcWidth / cellSize);
    let rows = Math.round(srcHeight / cellSize * charAspect);

    // Cap grid so each character is at least 5px wide — beyond that
    // characters are unreadable and we're just burning cycles.
    // Compute an effective cellSize so source sampling covers the full image.
    const minCharPx = 5;
    const maxCols = Math.floor(vpWidth / (minCharPx * charAspect));
    const maxRows = Math.floor(vpHeight / minCharPx);
    let effectiveCellSize = cellSize;
    if (cols > maxCols || rows > maxRows) {
      const scale = Math.min(maxCols / cols, maxRows / rows);
      cols = Math.round(cols * scale);
      rows = Math.round(rows * scale);
      // Recalculate cellSize so sampling spans the full source
      effectiveCellSize = srcWidth / cols;
    }

    const fontFromW = vpWidth / (cols * charAspect);
    const fontFromH = vpHeight / rows;
    const fontSize = Math.min(fontFromW, fontFromH);
    const charW = fontSize * charAspect;
    const charH = fontSize;
    return { cols, rows, fontSize, charW, charH, effectiveCellSize,
      canvasW: Math.ceil(cols * charW), canvasH: Math.ceil(rows * charH) };
  }

  render(canvas, ctx, imageData, srcWidth, srcHeight, settings, center = true, exportScale = 1) {
    const { cellSize, charset, charAspect, charsetFont,
            brightness: brightnessOffset, invert, colorMode } = settings;
    const pixels = imageData.data;

    // Use viewport for layout, then scale up for export
    const vpW = this.viewport.clientWidth;
    const vpH = this.viewport.clientHeight;
    const { cols, rows, fontSize, charW, charH, canvasW, canvasH, effectiveCellSize } =
      this.getLayout(srcWidth, srcHeight, cellSize, charAspect, vpW, vpH);

    // Scale output for export (same layout, higher resolution)
    const s = exportScale;
    const outW = Math.ceil(canvasW * s);
    const outH = Math.ceil(canvasH * s);
    const outFontSize = fontSize * s;
    const outCharW = charW * s;
    const outCharH = charH * s;

    canvas.width = outW;
    canvas.height = outH;

    if (center && s === 1) {
      canvas.style.left = Math.max(0, (vpW - canvasW) / 2) + 'px';
      canvas.style.top = Math.max(0, (vpH - canvasH) / 2) + 'px';
    }

    const isCrt = colorMode === 'green' || colorMode === 'amber' || colorMode === 'white';
    ctx.fillStyle = isCrt ? '#000' : '#0d0d1a';
    ctx.fillRect(0, 0, outW, outH);
    ctx.font = `${outFontSize}px ${charsetFont}`;
    ctx.textBaseline = 'top';

    for (let row = 0; row < rows; row++) {
      for (let col = 0; col < cols; col++) {
        const sx = Math.floor(col * effectiveCellSize + effectiveCellSize / 2);
        const sy = Math.floor(row * effectiveCellSize / charAspect + effectiveCellSize / 2);
        if (sx >= srcWidth || sy >= srcHeight) continue;

        const i = (sy * srcWidth + sx) * 4;
        const r = pixels[i], g = pixels[i + 1], b = pixels[i + 2], a = pixels[i + 3];

        let brightness = (0.299 * r + 0.587 * g + 0.114 * b) * (a / 255);
        brightness = Math.min(255, Math.max(0, brightness + brightnessOffset));
        if (invert) brightness = 255 - brightness;

        const tg = Math.pow(brightness / 255, 0.5);
        const ch = charset[Math.floor(tg * (charset.length - 1))];
        if (ch === ' ') continue;

        ctx.fillStyle = this.getFillStyle(colorMode, r, g, b, brightness);
        ctx.fillText(ch, col * outCharW, row * outCharH);
      }
    }
  }

  getFillStyle(mode, r, g, b, brightness) {
    const t = brightness / 255;
    const tv = Math.pow(t, 0.5);
    switch (mode) {
      case 'colour': return `rgb(${r},${g},${b})`;
      case 'green':  return `rgb(${Math.max(5,Math.floor(tv*50))},${Math.max(20,Math.floor(tv*255))},${Math.max(5,Math.floor(tv*50))})`;
      case 'amber':  return `rgb(${Math.max(20,Math.floor(tv*255))},${Math.max(8,Math.floor(tv*180))},0)`;
      case 'white':  { const v = Math.max(20,Math.floor(tv*255)); return `rgb(${v},${v},${v})`; }
      default:       { const v = Math.max(10,Math.floor(tv*255)); return `rgb(${v},${v},${v})`; }
    }
  }
}

// ── DigitalRain ──

const RAIN_CHARS = 'アイウエオカキクケコサシスセソタチツテトナニヌネノハヒフヘホマミムメモヤユヨラリルレロワヲン0123456789';
const BRIGHTNESS_LEVELS = 128;
const BASE_DIM_RATE = 0.03;
const BASE_ROWS = 20;  // low baseline so all resolutions get fast rain + dense drops
const RAIN_TARGET_FPS = 24;
const DROPS_PER_COL = 4;

class DigitalRain {
  constructor(renderer) {
    this.renderer = renderer;
    this.cols = 0;
    this.rows = 0;
    this.drops = [];       // per-column: { y (fractional row pos), speed }
    this.chars = null;     // Uint16Array flat grid — random char indices
    this.glow = null;      // Float32Array flat grid — current brightness 0..1 per cell
    this.bands = null;     // Uint8Array flat grid — quantised brightness band per cell
    this.smoothBrightness = null; // Float32Array — temporally smoothed brightness per cell
    this.rawBrightness = null;    // Float32Array — raw brightness per cell
    this.rafId = null;
    this.running = false;
    this.lastImageData = null;
    this.lastSrcWidth = 0;
    this.lastSrcHeight = 0;
    this.lastSettings = null;
    this.canvas = null;
    this.ctx = null;
  }

  get userSpeed() { return (this.lastSettings?.rainSpeed ?? 50) / 50; }
  get speedScale() { return Math.max(1, this.rows / BASE_ROWS) * this.userSpeed; }
  get dimRate() { return BASE_DIM_RATE * this.speedScale; }

  makeDrop(rows, allowDark = true) {
    const scale = Math.max(1, rows / BASE_ROWS) * 0.56 * this.userSpeed;
    const baseSpeed = 0.15 + Math.random() * 0.4;
    return {
      y: Math.random() * rows * 0.05,
      speed: baseSpeed * scale,
      lastRow: -1,
      trailGlow: 0,
      dark: allowDark && Math.random() < 0.07,
    };
  }

  init(cols, rows) {
    if (cols === this.cols && rows === this.rows) return;
    this.cols = cols;
    this.rows = rows;
    const total = cols * rows;

    // Scale drop count with resolution — more rows need more drops for coverage
    const dropsPerCol = Math.min(10, Math.max(DROPS_PER_COL, Math.ceil(rows / 20)));

    this.drops = [];
    for (let c = 0; c < cols; c++) {
      const colDrops = [];
      for (let d = 0; d < dropsPerCol; d++) {
        const drop = this.makeDrop(rows);
        drop.y = -(d / dropsPerCol) * rows - Math.random() * (rows / dropsPerCol);
        colDrops.push(drop);
      }
      this.drops.push(colDrops);
    }

    // Random characters
    this.chars = new Uint16Array(total);
    for (let i = 0; i < total; i++) {
      this.chars[i] = Math.floor(Math.random() * RAIN_CHARS.length);
    }

    // Per-cell glow (starts dim)
    this.glow = new Float32Array(total);

    // Temporally smoothed brightness and quantised bands
    this.smoothBrightness = null; // null = first frame, no blending
    this.bands = new Uint8Array(total);
  }

  start(canvas, ctx, imageData, srcWidth, srcHeight, settings) {
    this.canvas = canvas;
    this.ctx = ctx;
    this.lastImageData = imageData;
    this.lastSrcWidth = srcWidth;
    this.lastSrcHeight = srcHeight;
    this.lastSettings = settings;

    const { cellSize, charAspect } = settings;
    const vpW = this.renderer.viewport.clientWidth;
    const vpH = this.renderer.viewport.clientHeight;
    const layout = this.renderer.getLayout(srcWidth, srcHeight, cellSize, charAspect, vpW, vpH);
    this.init(layout.cols, layout.rows);
    this.computeBands();

    if (!this.running) {
      this.running = true;
      this.lastTick = 0;
      this.tick();
    }
  }

  stop() {
    this.running = false;
    if (this.rafId) { cancelAnimationFrame(this.rafId); this.rafId = null; }
    // Release large buffers
    this.glow = null;
    this.bands = null;
    this.chars = null;
    this.smoothBrightness = null;
    this.rawBrightness = null;
    this.drops = [];
    this.cols = 0;
    this.rows = 0;
  }

  updateSource(imageData, srcWidth, srcHeight) {
    this.lastImageData = imageData;
    this.lastSrcWidth = srcWidth;
    this.lastSrcHeight = srcHeight;
    this.computeBands();
  }

  updateSettings(settings) {
    const oldSpeed = this.userSpeed;
    this.lastSettings = settings;
    const newSpeed = this.userSpeed;
    const { cellSize, charAspect } = settings;
    const vpW = this.renderer.viewport.clientWidth;
    const vpH = this.renderer.viewport.clientHeight;
    const layout = this.renderer.getLayout(this.lastSrcWidth, this.lastSrcHeight, cellSize, charAspect, vpW, vpH);
    this.init(layout.cols, layout.rows);
    this.computeBands();

    // Rescale active drop speeds if speed changed
    if (oldSpeed !== newSpeed && oldSpeed > 0) {
      const ratio = newSpeed / oldSpeed;
      for (const colDrops of this.drops) {
        for (const drop of colDrops) {
          drop.speed *= ratio;
        }
      }
    }
  }

  // Quantise source image into brightness bands with auto-contrast and temporal smoothing
  computeBands() {
    if (!this.lastImageData) return;
    const settings = this.lastSettings;
    const { cellSize, charAspect, invert } = settings;
    const pixels = this.lastImageData.data;
    const srcWidth = this.lastSrcWidth;
    const srcHeight = this.lastSrcHeight;
    const { cols, rows } = this;
    const total = cols * rows;

    // Get effective cell size (accounts for viewport cap)
    const vpW = this.renderer.viewport.clientWidth;
    const vpH = this.renderer.viewport.clientHeight;
    const layout = this.renderer.getLayout(srcWidth, srcHeight, cellSize, charAspect, vpW, vpH);
    const ecs = layout.effectiveCellSize;

    const isFirstFrame = !this.smoothBrightness || this.smoothBrightness.length !== total;
    if (isFirstFrame) this.smoothBrightness = new Float32Array(total);

    if (!this.rawBrightness || this.rawBrightness.length !== total) {
      this.rawBrightness = new Float32Array(total);
    }

    let minB = 255, maxB = 0;
    for (let row = 0; row < rows; row++) {
      for (let col = 0; col < cols; col++) {
        const sx = Math.floor(col * ecs + ecs / 2);
        const sy = Math.floor(row * ecs / charAspect + ecs / 2);
        const idx = row * cols + col;

        if (sx >= srcWidth || sy >= srcHeight) {
          this.rawBrightness[idx] = 0;
          continue;
        }

        const i = (sy * srcWidth + sx) * 4;
        const r = pixels[i], g = pixels[i + 1], b = pixels[i + 2], a = pixels[i + 3];
        let brightness = (0.299 * r + 0.587 * g + 0.114 * b) * (a / 255);
        if (invert) brightness = 255 - brightness;

        this.rawBrightness[idx] = brightness;
        if (brightness < minB) minB = brightness;
        if (brightness > maxB) maxB = brightness;
      }
    }

    // Auto-contrast: stretch actual range to fill 0–255
    // Use 2nd/98th percentile to avoid outliers blowing the range
    const range = maxB - minB;
    const floor = minB + range * 0.02;
    const ceil = maxB - range * 0.02;
    const span = Math.max(1, ceil - floor);

    // Second pass: apply auto-contrast, temporal smoothing, and quantise
    const blend = isFirstFrame ? 1.0 : 0.3;

    for (let idx = 0; idx < total; idx++) {
      // Stretch to 0–255
      const stretched = Math.min(255, Math.max(0, ((this.rawBrightness[idx] - floor) / span) * 255));

      // Temporal blend
      const smoothed = this.smoothBrightness[idx] * (1 - blend) + stretched * blend;
      this.smoothBrightness[idx] = smoothed;

      this.bands[idx] = Math.floor(Math.pow(smoothed / 255, 0.5) * (BRIGHTNESS_LEVELS - 1) + 0.5);
    }
  }

  tick() {
    if (!this.running) return;

    const now = performance.now();
    const elapsed = now - (this.lastTick || 0);
    const interval = 1000 / RAIN_TARGET_FPS;

    if (elapsed >= interval) {
      this.advance();
      this.renderFrame();
      this.lastTick = now;
    }

    this.rafId = requestAnimationFrame(() => this.tick());
  }

  advance() {
    const { cols, rows, drops, glow, bands, chars } = this;

    // Dim cells toward a sustain floor based on their brightness band.
    // Bright areas hold a higher base glow, dark areas fade to near-black.
    const dimRate = this.dimRate;
    const maxBand = BRIGHTNESS_LEVELS - 1;
    for (let i = 0; i < glow.length; i++) {
      const bandT = bands[i] / maxBand;
      const sustain = Math.pow(bandT, 1.3) * 0.7;
      if (glow[i] > sustain) {
        glow[i] = Math.max(sustain, glow[i] - dimRate);
      }
    }

    // Force a percentage of cells to black — creates gaps for the rain look
    const killCount = Math.floor(glow.length * 0.035);
    for (let i = 0; i < killCount; i++) {
      const idx = Math.floor(Math.random() * glow.length);
      glow[idx] = 0;
    }

    // Advance all drops in all columns
    for (let c = 0; c < cols; c++) {
      const colDrops = drops[c];
      for (const drop of colDrops) {
        const prevRow = drop.lastRow;
        drop.y += drop.speed;
        const currentRow = Math.floor(drop.y);

        // Reset when off screen
        if (currentRow >= rows) {
          drop.y = Math.random() * rows * 0.05;
          const scale = this.speedScale * 0.56;
          drop.speed = (0.15 + Math.random() * 0.4) * scale;
          drop.lastRow = -1;
          drop.trailGlow = 0;
          drop.dark = Math.random() < 0.07;
          continue;
        }

        // Process new rows the drop has moved through
        const startRow = Math.max(0, prevRow + 1);
        const endRow = Math.min(rows - 1, currentRow);

        for (let r = startRow; r <= endRow; r++) {
          const idx = r * cols + c;

          // Dark drop: wipe cell to black, skip all other logic
          if (drop.dark) {
            glow[idx] = 0;
            chars[idx] = Math.floor(Math.random() * RAIN_CHARS.length);
            continue;
          }

          const bandHere = bands[idx];
          const bandAbove = r > 0 ? bands[(r - 1) * cols + c] : bandHere;
          const contrast = Math.abs(bandHere - bandAbove);
          const bandT = bandHere / (BRIGHTNESS_LEVELS - 1);

          // Real edge → reset trail
          if (contrast >= 4) {
            drop.trailGlow = contrast >= 8 ? 1.0 : (contrast >= 6 ? 0.85 : 0.65);
          }

          // The trail decays each cell — this IS the rain effect
          drop.trailGlow *= 0.88;

          // Cell glow = max of trail glow and band-based fill
          let targetGlow = drop.trailGlow;

          // Brightness fill — gives form/shading between edge outlines
          if (bandT >= 7/8) {
            targetGlow = Math.max(targetGlow, 0.8);
          } else if (bandT >= 6/8) {
            targetGlow = Math.max(targetGlow, 0.65);
          } else if (bandT >= 5/8) {
            targetGlow = Math.max(targetGlow, 0.5);
          } else if (bandT >= 4/8) {
            targetGlow = Math.max(targetGlow, 0.38);
          } else if (bandT >= 3/8) {
            targetGlow = Math.max(targetGlow, 0.25);
          } else if (bandT >= 2/8) {
            targetGlow = Math.max(targetGlow, 0.14);
          } else if (bandT >= 1/8) {
            targetGlow = Math.max(targetGlow, 0.06);
          }

          glow[idx] = Math.max(glow[idx], targetGlow);

          // Randomise the character at this cell
          chars[idx] = Math.floor(Math.random() * RAIN_CHARS.length);
        }

        drop.lastRow = currentRow;
      }
    }

    // Randomly flicker ~1% of characters
    const flickers = Math.floor(cols * rows * 0.01);
    for (let i = 0; i < flickers; i++) {
      const idx = Math.floor(Math.random() * chars.length);
      chars[idx] = Math.floor(Math.random() * RAIN_CHARS.length);
    }
  }

  renderFrame() {
    const settings = this.lastSettings;
    if (!settings || !this.lastImageData) return;

    const { cellSize, charAspect, charsetFont } = settings;
    const srcWidth = this.lastSrcWidth;
    const srcHeight = this.lastSrcHeight;

    const vpW = this.renderer.viewport.clientWidth;
    const vpH = this.renderer.viewport.clientHeight;
    const { cols, rows, fontSize, charW, charH, canvasW, canvasH } =
      this.renderer.getLayout(srcWidth, srcHeight, cellSize, charAspect, vpW, vpH);

    const canvas = this.canvas;
    const ctx = this.ctx;

    canvas.width = canvasW;
    canvas.height = canvasH;
    canvas.style.left = Math.max(0, (vpW - canvasW) / 2) + 'px';
    canvas.style.top = Math.max(0, (vpH - canvasH) / 2) + 'px';

    ctx.fillStyle = '#000';
    ctx.fillRect(0, 0, canvasW, canvasH);
    ctx.font = `${fontSize}px ${charsetFont}`;
    ctx.textBaseline = 'top';

    for (let row = 0; row < rows; row++) {
      for (let col = 0; col < cols; col++) {
        const idx = row * cols + col;
        const g = this.glow[idx];
        if (g < 0.04) continue;

        const ch = RAIN_CHARS[this.chars[idx]];

        // Apply gamma for perceptual brightness + floor for visibility
        const gv = Math.pow(g, 0.5);
        if (g > 0.85) {
          const w = Math.floor(180 + 75 * gv);
          ctx.fillStyle = `rgb(${w},255,${w})`;
        } else {
          const gi = Math.max(20, Math.floor(gv * 255));
          const ri = Math.max(5, Math.floor(gv * 50));
          ctx.fillStyle = `rgb(${ri},${gi},${ri})`;
        }

        ctx.fillText(ch, col * charW, row * charH);
      }
    }
  }
}

// ── SourceManager ──

class SourceManager {
  constructor() {
    this.type = null;       // 'image' | 'gif' | 'video'
    this.image = null;
    this.imageUrl = null;
    this.gifFrames = null;
    this.gifWidth = 0;
    this.gifHeight = 0;
    this.video = null;
    this.sourceCanvas = document.getElementById('source-canvas');
    this.sourceCtx = this.sourceCanvas.getContext('2d', { willReadFrequently: true });
  }

  get isAnimated() { return this.type === 'gif' || this.type === 'video'; }
  get frameCount() { return this.gifFrames?.length ?? 0; }
  get width() {
    if (this.type === 'image') return this.image.width;
    if (this.type === 'gif') return this.gifWidth;
    if (this.type === 'video') return this.video.videoWidth;
    return 0;
  }
  get height() {
    if (this.type === 'image') return this.image.height;
    if (this.type === 'gif') return this.gifHeight;
    if (this.type === 'video') return this.video.videoHeight;
    return 0;
  }

  reset() {
    if (this.imageUrl) {
      URL.revokeObjectURL(this.imageUrl);
      this.imageUrl = null;
    }
    if (this.video) {
      this.video.pause();
      URL.revokeObjectURL(this.video.src);
    }
    this.type = null;
    this.image = null;
    this.gifFrames = null;
    this.video = null;
  }

  async load(file) {
    this.reset();
    const isGif = file.type === 'image/gif' || file.name.toLowerCase().endsWith('.gif');
    const isVid = file.type.startsWith('video/') || /\.(mp4|webm|ogg|mov)$/i.test(file.name);

    if (isGif) return this.loadGif(file);
    if (isVid) return this.loadVideo(file);
    return this.loadImage(file);
  }

  loadImage(file) {
    return new Promise((resolve, reject) => {
      const img = new Image();
      img.onload = () => {
        this.type = 'image';
        this.image = img;
        resolve();
      };
      img.onerror = () => reject(new Error('Failed to load image'));
      if (this.imageUrl) URL.revokeObjectURL(this.imageUrl);
      this.imageUrl = URL.createObjectURL(file);
      img.src = this.imageUrl;
    });
  }

  async loadGif(file) {
    const buf = await file.arrayBuffer();
    const gif = parseGIF(buf);
    const frames = decompressFrames(gif, true);

    if (frames.length <= 1) {
      return this.loadImage(file);
    }

    this.gifWidth = gif.lsd?.width || frames[0].dims.width;
    this.gifHeight = gif.lsd?.height || frames[0].dims.height;

    const comp = document.createElement('canvas');
    comp.width = this.gifWidth;
    comp.height = this.gifHeight;
    const compCtx = comp.getContext('2d');

    this.gifFrames = [];
    for (const frame of frames) {
      const patch = new ImageData(
        new Uint8ClampedArray(frame.patch),
        frame.dims.width, frame.dims.height
      );
      const tmp = document.createElement('canvas');
      tmp.width = frame.dims.width;
      tmp.height = frame.dims.height;
      tmp.getContext('2d').putImageData(patch, 0, 0);
      compCtx.drawImage(tmp, frame.dims.left, frame.dims.top);

      this.gifFrames.push(compCtx.getImageData(0, 0, this.gifWidth, this.gifHeight));

      if (frame.disposalType === 2) {
        compCtx.clearRect(frame.dims.left, frame.dims.top, frame.dims.width, frame.dims.height);
      }
    }

    this.type = 'gif';
  }

  loadVideo(file) {
    return new Promise((resolve, reject) => {
      const video = document.createElement('video');
      video.muted = true;
      video.loop = true;
      video.playsInline = true;
      video.preload = 'auto';
      video.onloadeddata = () => {
        this.type = 'video';
        this.video = video;
        resolve();
      };
      video.onerror = () => reject(new Error('Failed to load video'));
      video.src = URL.createObjectURL(file);
    });
  }

  getImageData(frameIndex) {
    switch (this.type) {
      case 'image':
        this.sourceCanvas.width = this.image.width;
        this.sourceCanvas.height = this.image.height;
        this.sourceCtx.drawImage(this.image, 0, 0);
        return this.sourceCtx.getImageData(0, 0, this.image.width, this.image.height);
      case 'gif':
        return this.gifFrames[frameIndex];
      case 'video':
        this.sourceCanvas.width = this.video.videoWidth;
        this.sourceCanvas.height = this.video.videoHeight;
        this.sourceCtx.drawImage(this.video, 0, 0);
        return this.sourceCtx.getImageData(0, 0, this.video.videoWidth, this.video.videoHeight);
      default:
        return null;
    }
  }
}

// ── Player ──

class Player {
  constructor(source, settings, onFrame) {
    this.source = source;
    this.settings = settings;
    this.onFrame = onFrame;
    this.playing = false;
    this.currentFrame = 0;
    this.timer = null;
    this.rafId = null;
  }

  get canPlay() { return this.source.isAnimated; }

  play() {
    if (!this.canPlay || this.playing) return;
    this.playing = true;

    if (this.source.type === 'video') {
      this.source.video.play();
      this.startVideoLoop();
    } else {
      this.startGifLoop();
    }
  }

  pause() {
    this.playing = false;
    if (this.timer) { clearInterval(this.timer); this.timer = null; }
    if (this.rafId) { cancelAnimationFrame(this.rafId); this.rafId = null; }
    if (this.source.type === 'video' && this.source.video) {
      this.source.video.pause();
    }
  }

  stop() {
    this.pause();
    this.currentFrame = 0;
  }

  step(direction) {
    if (this.playing) return;
    if (this.source.type === 'video') {
      const v = this.source.video;
      v.currentTime = Math.max(0, Math.min(v.duration, v.currentTime + direction));
      v.onseeked = () => { this.onFrame(); v.onseeked = null; };
    } else if (this.source.type === 'gif') {
      const step = Math.max(1, this.settings.fps) * direction;
      const len = this.source.frameCount;
      this.currentFrame = ((this.currentFrame + step) % len + len) % len;
      this.onFrame();
    }
  }

  restartFps() {
    if (!this.playing) return;
    this.pause();
    this.play();
  }

  startGifLoop() {
    const interval = 1000 / this.settings.fps;
    this.timer = setInterval(() => {
      this.currentFrame = (this.currentFrame + 1) % this.source.frameCount;
      this.onFrame();
    }, interval);
  }

  startVideoLoop() {
    let lastRender = 0;
    const tick = (ts) => {
      if (!this.source.video || this.source.video.paused) return;
      if (ts - lastRender >= 1000 / this.settings.fps) {
        this.onFrame();
        lastRender = ts;
      }
      this.rafId = requestAnimationFrame(tick);
    };
    this.rafId = requestAnimationFrame(tick);
  }

  getFrameInfo() {
    if (this.source.type === 'video' && this.source.video) {
      return `${formatTime(this.source.video.currentTime)} / ${formatTime(this.source.video.duration)}`;
    }
    if (this.source.type === 'gif') {
      return `Frame ${this.currentFrame + 1} / ${this.source.frameCount}`;
    }
    return '';
  }
}

// ── Exporter ──

class Exporter {
  constructor(source, settings, renderer, viewport, comparePosition = null, compareFlipped = false, isRain = false, originalSize = false) {
    this.source = source;
    this.settings = settings;
    this.renderer = renderer;
    this.viewport = viewport;
    this.comparePosition = comparePosition;
    this.compareFlipped = compareFlipped;
    this.isRain = isRain;

    // Calculate export scale: same layout as viewport but scaled up to source dimensions
    if (originalSize) {
      const vpW = viewport.clientWidth;
      const vpH = viewport.clientHeight;
      this.exportScale = Math.max(1, Math.min(source.width / vpW, source.height / vpH));
    } else {
      this.exportScale = 1;
    }
    // Lazily-created reusable canvases for compare-mode export
    this.compareTempCanvas = null;
    this.compareAsciiSnapshot = null;
  }

  async export(format, onProgress) {
    const offCanvas = document.createElement('canvas');
    const offCtx = offCanvas.getContext('2d');
    const fps = this.settings.fps;

    // Set up rain instance if needed
    const rainExport = this.initRainExport(offCanvas, offCtx);

    // Render first frame to establish canvas size
    if (!rainExport) {
      const firstData = this.source.getImageData(0);
      this.renderer.render(offCanvas, offCtx, firstData,
        this.source.width, this.source.height, this.settings, false, this.exportScale);
    }

    if (format === 'gif') {
      return this.exportAsGif(offCanvas, offCtx, fps, onProgress, rainExport);
    }
    return this.exportAsWebm(offCanvas, offCtx, fps, onProgress, rainExport);
  }

  initRainExport(offCanvas, offCtx) {
    if (!this.isRain) return null;

    const rain = new DigitalRain(this.renderer);
    const firstData = this.source.getImageData(0);
    rain.start(offCanvas, offCtx, firstData,
      this.source.width, this.source.height, this.settings);
    rain.stop();

    const { cellSize, charAspect } = this.settings;
    const vpW = this.renderer.viewport.clientWidth;
    const vpH = this.renderer.viewport.clientHeight;
    const layout = this.renderer.getLayout(this.source.width, this.source.height, cellSize, charAspect, vpW, vpH);
    rain.cols = 0; rain.rows = 0;
    rain.init(layout.cols, layout.rows);
    rain.canvas = offCanvas;
    rain.ctx = offCtx;
    rain.lastImageData = firstData;
    rain.lastSrcWidth = this.source.width;
    rain.lastSrcHeight = this.source.height;
    rain.lastSettings = this.settings;
    rain.computeBands();
    for (let w = 0; w < 60; w++) rain.advance();
    rain.renderFrame();
    return rain;
  }

  async exportAsWebm(offCanvas, offCtx, fps, onProgress, rainExport) {
    const frameDurationMicros = 1_000_000 / fps;

    const muxerTarget = new ArrayBufferTarget();
    const muxer = new Muxer({
      target: muxerTarget,
      video: {
        codec: 'V_VP9',
        width: offCanvas.width,
        height: offCanvas.height,
        frameRate: fps,
      },
    });

    const encoder = new VideoEncoder({
      output: (chunk, meta) => muxer.addVideoChunk(chunk, meta),
      error: e => console.error('VideoEncoder error:', e),
    });

    encoder.configure({
      codec: 'vp09.00.10.08',
      width: offCanvas.width,
      height: offCanvas.height,
      bitrate: 5_000_000,
      framerate: fps,
    });

    if (this.source.type === 'video') {
      await this.encodeFrames(offCanvas, offCtx, encoder, fps, frameDurationMicros, onProgress, rainExport, 'webm');
    } else if (this.source.type === 'image' && rainExport) {
      await this.encodeFramesStaticRain(offCanvas, offCtx, encoder, fps, frameDurationMicros, onProgress, rainExport, 'webm');
    } else {
      await this.encodeFramesGifSource(offCanvas, offCtx, encoder, fps, frameDurationMicros, onProgress, rainExport, 'webm');
    }

    await encoder.flush();
    encoder.close();
    muxer.finalize();

    return new Blob([muxerTarget.buffer], { type: 'video/webm' });
  }

  async exportAsGif(offCanvas, offCtx, fps, onProgress, rainExport) {
    const gif = GIFEncoder();
    const delay = Math.round(1000 / fps);
    const w = offCanvas.width;
    const h = offCanvas.height;

    let frameCount = 0;
    const addFrame = () => {
      const imageData = offCtx.getImageData(0, 0, w, h);
      const palette = quantize(imageData.data, 256);
      const index = applyPalette(imageData.data, palette);
      gif.writeFrame(index, w, h, {
        palette,
        delay,
        repeat: 0,
        dispose: frameCount === 0 ? 0 : 1,
      });
      frameCount++;
    };

    if (this.source.type === 'video') {
      await this.encodeFrames(offCanvas, offCtx, null, fps, 0, onProgress, rainExport, 'gif', addFrame);
    } else if (this.source.type === 'image' && rainExport) {
      await this.encodeFramesStaticRain(offCanvas, offCtx, null, fps, 0, onProgress, rainExport, 'gif', addFrame);
    } else {
      await this.encodeFramesGifSource(offCanvas, offCtx, null, fps, 0, onProgress, rainExport, 'gif', addFrame);
    }

    gif.finish();
    return new Blob([gif.bytesView()], { type: 'image/gif' });
  }

  // Encode rain effect over a static image for a 3-second loop
  async encodeFramesStaticRain(offCanvas, offCtx, encoder, fps, frameDuration, onProgress, rainExport, format, addGifFrame) {
    const totalFrames = fps * 3; // 3 second loop
    const data = this.source.getImageData(0);

    for (let i = 0; i < totalFrames; i++) {
      this.renderExportFrame(offCanvas, offCtx, data, rainExport);

      if (format === 'webm') {
        const frame = new VideoFrame(offCanvas, { timestamp: i * frameDuration });
        encoder.encode(frame, { keyFrame: i % (fps * 2) === 0 });
        frame.close();
      } else {
        addGifFrame();
      }

      onProgress(Math.floor(((i + 1) / totalFrames) * 100));
      if (i % 5 === 0) await new Promise(r => setTimeout(r, 0));
    }
  }

  // Encode frames from video source
  async encodeFrames(offCanvas, offCtx, encoder, fps, frameDuration, onProgress, rainExport, format, addGifFrame) {
    const video = this.source.video;
    video.currentTime = 0;
    await new Promise(r => { video.onseeked = r; });

    const totalFrames = Math.ceil(video.duration * fps);
    for (let i = 0; i < totalFrames; i++) {
      video.currentTime = i / fps;
      await new Promise(r => { video.onseeked = r; });

      const data = this.source.getImageData();
      this.renderExportFrame(offCanvas, offCtx, data, rainExport);

      if (format === 'webm') {
        const frame = new VideoFrame(offCanvas, { timestamp: i * frameDuration });
        encoder.encode(frame, { keyFrame: i % (fps * 2) === 0 });
        frame.close();
      } else {
        addGifFrame();
      }

      onProgress(Math.floor((i / totalFrames) * 100));
      if (i % 5 === 0) await new Promise(r => setTimeout(r, 0));
    }
  }

  // Encode frames from GIF source
  async encodeFramesGifSource(offCanvas, offCtx, encoder, fps, frameDuration, onProgress, rainExport, format, addGifFrame) {
    const total = this.source.frameCount;
    for (let i = 0; i < total; i++) {
      const data = this.source.getImageData(i);
      this.renderExportFrame(offCanvas, offCtx, data, rainExport);

      if (format === 'webm') {
        const frame = new VideoFrame(offCanvas, { timestamp: i * frameDuration });
        encoder.encode(frame, { keyFrame: i % (fps * 2) === 0 });
        frame.close();
      } else {
        addGifFrame();
      }

      onProgress(Math.floor(((i + 1) / total) * 100));
      if (i % 5 === 0) await new Promise(r => setTimeout(r, 0));
    }
  }

  renderExportFrame(offCanvas, offCtx, data, rainExport) {
    if (rainExport) {
      rainExport.updateSource(data, this.source.width, this.source.height);
      rainExport.advance();
      rainExport.renderFrame();
    } else {
      this.renderer.render(offCanvas, offCtx, data,
        this.source.width, this.source.height, this.settings, false, this.exportScale);
    }

    // If compare mode, composite original into the correct portion
    if (this.comparePosition !== null) {
      const w = offCanvas.width;
      const h = offCanvas.height;
      const splitX = Math.round(w * this.comparePosition);

      if (!this.compareTempCanvas) {
        this.compareTempCanvas = document.createElement('canvas');
      }
      if (this.compareTempCanvas.width !== this.source.width || this.compareTempCanvas.height !== this.source.height) {
        this.compareTempCanvas.width = this.source.width;
        this.compareTempCanvas.height = this.source.height;
      }
      this.compareTempCanvas.getContext('2d').putImageData(data, 0, 0);

      // Copy ASCII content, redraw as composite
      if (!this.compareAsciiSnapshot) {
        this.compareAsciiSnapshot = document.createElement('canvas');
      }
      if (this.compareAsciiSnapshot.width !== w || this.compareAsciiSnapshot.height !== h) {
        this.compareAsciiSnapshot.width = w;
        this.compareAsciiSnapshot.height = h;
      }
      this.compareAsciiSnapshot.getContext('2d').drawImage(offCanvas, 0, 0);

      offCtx.clearRect(0, 0, w, h);

      const origRect = this.compareFlipped
        ? [splitX, 0, w - splitX, h]
        : [0, 0, splitX, h];
      const asciiRect = this.compareFlipped
        ? [0, 0, splitX, h]
        : [splitX, 0, w - splitX, h];

      // Draw original portion
      offCtx.save();
      offCtx.beginPath();
      offCtx.rect(...origRect);
      offCtx.clip();
      offCtx.drawImage(this.compareTempCanvas, 0, 0, w, h);
      offCtx.restore();

      // Draw ASCII portion
      offCtx.save();
      offCtx.beginPath();
      offCtx.rect(...asciiRect);
      offCtx.clip();
      offCtx.drawImage(this.compareAsciiSnapshot, 0, 0);
      offCtx.restore();
    }
  }

}

// ── Utilities ──

function formatTime(secs) {
  const m = Math.floor(secs / 60);
  const s = Math.floor(secs % 60).toString().padStart(2, '0');
  return `${m}:${s}`;
}

function downloadBlob(blob, filename) {
  const a = document.createElement('a');
  a.href = URL.createObjectURL(blob);
  a.download = filename;
  a.click();
  URL.revokeObjectURL(a.href);
}

// ── App ──

class App {
  constructor() {
    this.el = {
      uploadArea:       document.getElementById('upload-area'),
      fileInput:        document.getElementById('file-input'),
      viewport:         document.getElementById('output-viewport'),
      asciiCanvas:      document.getElementById('ascii-canvas'),
      mobileFooter:     document.getElementById('mobile-footer'),
      mobileFooterBar:  document.getElementById('mobile-footer-bar'),
      mobileOverlay:    document.getElementById('mobile-overlay'),
      overlayClose:     document.getElementById('overlay-close'),
      pauseOverlay:     document.getElementById('pause-overlay'),
      transportPlay:    document.getElementById('transport-play'),
      stepBack:         document.getElementById('step-back'),
      stepFwd:          document.getElementById('step-fwd'),
      recordingOverlay: document.getElementById('recording-overlay'),
      recordingSnapshot:document.getElementById('recording-snapshot'),
      recordingLabel:   document.getElementById('recording-label'),
      exportDialog:     document.getElementById('export-dialog'),
      exportCancel:     document.getElementById('export-cancel'),
      originalCanvas:   document.getElementById('original-canvas'),
      compareBtn:       document.getElementById('compare-btn'),
      compareSlider:    document.getElementById('compare-slider'),
      compareHandle:    document.getElementById('compare-handle'),
    };

    this.asciiCtx = this.el.asciiCanvas.getContext('2d');
    this.originalCtx = this.el.originalCanvas.getContext('2d');
    this.source = new SourceManager();
    this.settings = new Settings(key => this.onSettingChange(key));
    this.renderer = new AsciiRenderer(this.el.viewport);
    this.rain = new DigitalRain(this.renderer);
    this.player = null;
    this.exporting = false;
    this.comparing = false;
    this.comparePosition = 0.5;
    this.compareFlipped = false;
    this.rainMode = false;
    this.preRainSettings = null;

    this.bindEvents();

    // Disable download until a file is loaded
    this.settings.all('download-btn').forEach(b => b.disabled = true);

    // Restore rain mode if it was saved
    if (this.settings.savedRainMode) {
      this.preRainSettings = this.settings.savedPreRain;
      this.toggleRainMode();
    }
  }

  // ── Event binding ──

  bindEvents() {
    const { el } = this;

    // Mobile overlay
    el.mobileFooterBar.addEventListener('click', () => el.mobileFooter.classList.add('open'));
    el.overlayClose.addEventListener('click', e => { e.stopPropagation(); el.mobileFooter.classList.remove('open'); });
    el.mobileOverlay.addEventListener('click', e => { if (e.target === el.mobileOverlay) el.mobileFooter.classList.remove('open'); });

    // Upload
    el.uploadArea.addEventListener('click', () => el.fileInput.click());
    this.settings.all('new-upload-btn').forEach(b => b.addEventListener('click', () => { el.fileInput.click(); this.settings.closeMobileDrawer(); }));
    el.fileInput.addEventListener('change', () => { if (el.fileInput.files.length) this.handleFile(el.fileInput.files[0]); });

    // Prevent browser default file-open on drag anywhere on the page
    document.addEventListener('dragover', e => e.preventDefault());
    document.addEventListener('drop', e => e.preventDefault());

    // Drag-drop on upload area
    el.uploadArea.addEventListener('dragover', e => { e.preventDefault(); el.uploadArea.classList.add('dragover'); });
    el.uploadArea.addEventListener('dragleave', () => el.uploadArea.classList.remove('dragover'));
    el.uploadArea.addEventListener('drop', e => { e.preventDefault(); el.uploadArea.classList.remove('dragover'); if (e.dataTransfer.files.length) this.handleFile(e.dataTransfer.files[0]); });

    // Drag-drop on viewport
    el.viewport.addEventListener('dragover', e => { e.preventDefault(); el.viewport.style.outline = '2px solid #00ff88'; el.viewport.style.outlineOffset = '-2px'; });
    el.viewport.addEventListener('dragleave', () => { el.viewport.style.outline = ''; el.viewport.style.outlineOffset = ''; });
    el.viewport.addEventListener('drop', e => { e.preventDefault(); el.viewport.style.outline = ''; el.viewport.style.outlineOffset = ''; if (e.dataTransfer.files.length) this.handleFile(e.dataTransfer.files[0]); });

    // Click-to-pause on viewport (suppress if we just finished dragging the compare slider)
    el.viewport.addEventListener('click', e => {
      if (this._wasDragging) { this._wasDragging = false; return; }
      if (e.target.closest('.transport')) return;
      if (!this.player?.canPlay || this.exporting) return;
      this.togglePlayback();
    });

    // Transport controls
    el.transportPlay.addEventListener('click', e => { e.stopPropagation(); this.play(); });
    el.stepBack.addEventListener('click', e => { e.stopPropagation(); this.player?.step(-1); });
    el.stepFwd.addEventListener('click', e => { e.stopPropagation(); this.player?.step(1); });

    // Panel play/pause
    this.settings.all('play-pause-btn').forEach(btn => {
      btn.addEventListener('click', () => this.togglePlayback());
    });

    // Download PNG — snapshot what's currently on screen
    this.settings.all('download-btn').forEach(btn => {
      btn.addEventListener('click', () => {
        if (this.comparing) {
          const frameIndex = this.player?.currentFrame ?? 0;
          const data = this.source.getImageData(frameIndex);
          if (!data) return;
          const compCanvas = document.createElement('canvas');
          const compCtx = compCanvas.getContext('2d');
          this.compositeCompare(compCanvas, compCtx, el.asciiCanvas, data);
          compCanvas.toBlob(blob => downloadBlob(blob, 'ascii-art.png'), 'image/png');
        } else {
          el.asciiCanvas.toBlob(blob => downloadBlob(blob, 'ascii-art.png'), 'image/png');
        }
      });
    });

    // Export video
    // Export: open format dialog
    this.settings.all('record-btn').forEach(btn => {
      btn.addEventListener('click', () => {
        if (!this.exporting) el.exportDialog.showModal();
      });
    });

    el.exportCancel.addEventListener('click', () => el.exportDialog.close());

    el.exportDialog.querySelectorAll('.export-option').forEach(btn => {
      btn.addEventListener('click', () => {
        const format = btn.dataset.format;
        el.exportDialog.close();
        this.exportVideo(format, true);
      });
    });

    window.addEventListener('resize', () => {
      if (this.rain.running) this.rain.updateSettings(this.settings);
      else this.renderCurrentFrame();
      if (this.comparing) this.renderOriginal();
    });

    // Digital Rain toggle
    this.settings.all('rain-toggle-btn').forEach(btn => {
      btn.addEventListener('click', () => { this.toggleRainMode(); this.settings.closeMobileDrawer(); });
    });

    // Compare button
    el.compareBtn.addEventListener('click', (e) => {
      e.stopPropagation();
      this.toggleCompare();
    });

    const slider = this.el.compareSlider;
    const onMove = (clientX) => {
      const canvasRect = this.el.asciiCanvas.getBoundingClientRect();
      this.comparePosition = Math.max(0, Math.min(1, (clientX - canvasRect.left) / canvasRect.width));
      this.updateCompareClip();
    };

    slider.addEventListener('mousedown', (e) => {
      e.preventDefault();
      onMove(e.clientX);
      const move = (e) => onMove(e.clientX);
      const up = () => { this._wasDragging = true; document.removeEventListener('mousemove', move); document.removeEventListener('mouseup', up); };
      document.addEventListener('mousemove', move);
      document.addEventListener('mouseup', up);
    });

    slider.addEventListener('touchstart', (e) => {
      e.preventDefault();
      onMove(e.touches[0].clientX);
      const move = (e) => onMove(e.touches[0].clientX);
      const end = () => { this._wasDragging = true; document.removeEventListener('touchmove', move); document.removeEventListener('touchend', end); };
      document.addEventListener('touchmove', move);
      document.addEventListener('touchend', end);
    });

    slider.addEventListener('dblclick', (e) => {
      e.stopPropagation();
      this.compareFlipped = !this.compareFlipped;
      this.updateCompareClip();
    });
  }

  // ── Settings change ──

  onSettingChange(key) {
    if (key === 'fps' && this.player?.playing) {
      this.player.restartFps();
    }

    if (this.rainMode) {
      if (key === 'rainDetail') {
        // Update resolution to match new detail level and restart rain
        const detail = this.settings.rainDetail;
        this.settings.all('resolution-input').forEach(el => el.value = String(detail));
        this.settings.all('resolution-val').forEach(el => el.textContent = String(detail));
        this.rain.stop();
        this.startRain();
      } else if (this.rain.running) {
        this.rain.updateSettings(this.settings);
      }
    } else {
      this.renderCurrentFrame();
    }
  }

  toggleRainMode() {
    this.rainMode = !this.rainMode;

    // Persist rain mode
    this.settings.save({ 'rain-mode': this.rainMode });

    // Toggle UI state
    this.settings.all('rain-toggle-btn').forEach(b => b.classList.toggle('active', this.rainMode));

    if (this.rainMode) {
      // Stash current settings (only if not already stashed from a previous session)
      if (!this.preRainSettings) {
        this.preRainSettings = {
          resolution: this.settings.get('resolution-input'),
          brightness: this.settings.get('brightness-input'),
        };
      }

      // Force resolution from rain detail, brightness to 0
      const detail = this.settings.rainDetail;
      this.settings.all('resolution-input').forEach(el => el.value = String(detail));
      this.settings.all('resolution-val').forEach(el => el.textContent = String(detail));
      this.settings.all('brightness-input').forEach(el => el.value = '0');
      this.settings.all('brightness-val').forEach(el => el.textContent = '0');
      this.settings.save({ 'rain-mode': true, 'pre-rain': this.preRainSettings });

      // Hide standard controls
      document.querySelectorAll('.standard-controls').forEach(el => el.style.display = 'none');
      document.querySelectorAll('.rain-controls').forEach(el => el.style.display = '');

      // Show export button for static images in rain mode (3s loop)
      if (this.source.type === 'image') {
        this.settings.all('record-btn').forEach(el => el.style.display = '');
      }

      this.startRain();
    } else {
      // Restore previous settings
      if (this.preRainSettings) {
        this.settings.all('resolution-input').forEach(el => el.value = this.preRainSettings.resolution);
        this.settings.all('resolution-val').forEach(el => el.textContent = this.preRainSettings.resolution);
        this.settings.all('brightness-input').forEach(el => el.value = this.preRainSettings.brightness);
        this.settings.all('brightness-val').forEach(el => el.textContent = this.preRainSettings.brightness);
        this.preRainSettings = null;
        this.settings.save({ 'rain-mode': false });
      }

      // Show standard controls
      document.querySelectorAll('.standard-controls').forEach(el => el.style.display = '');
      document.querySelectorAll('.rain-controls').forEach(el => el.style.display = 'none');

      // Hide export button if source is static image (no animation without rain)
      if (this.source.type === 'image') {
        this.settings.all('record-btn').forEach(el => el.style.display = 'none');
      }

      this.rain.stop();
      this.renderCurrentFrame();
    }
  }

  // ── File loading ──

  async handleFile(file) {
    this.player?.stop();
    this.rain.stop();
    this.hideTransport();
    if (this.comparing) this.toggleCompare();
    this.settings.all('anim-section').forEach(el => el.style.display = 'none');
    this.settings.all('record-btn').forEach(el => el.style.display = 'none');
    this.el.fileInput.value = '';

    try {
      await this.source.load(file);
    } catch (e) {
      console.error('Failed to load file:', e);
      alert('Could not load that file. Please try a different image or video.');
      return;
    }

    this.el.uploadArea.style.display = 'none';
    this.el.viewport.style.display = 'block';
    this.el.compareBtn.classList.add('visible');
    this.settings.all('download-btn').forEach(b => b.disabled = false);

    this.player = new Player(this.source, this.settings, () => this.renderCurrentFrame());

    if (this.source.isAnimated) {
      this.settings.all('anim-section').forEach(el => el.style.display = 'block');
      this.settings.all('record-btn').forEach(el => el.style.display = '');
      this.renderCurrentFrame();
      this.player.play();
      this.setPlayPauseLabel('Pause');
    } else {
      this.renderCurrentFrame();
      // Show export for static images in rain mode (3s loop)
      if (this.rainMode) {
        this.settings.all('record-btn').forEach(el => el.style.display = '');
      }
    }
  }

  // ── Rendering ──

  renderCurrentFrame() {
    if (!this.source.type) return;
    const frameIndex = this.player?.currentFrame ?? 0;
    const data = this.source.getImageData(frameIndex);
    if (!data) return;

    if (this.rainMode) {
      // Feed updated source data to running Digital Rain effect
      if (this.rain.running) {
        this.rain.updateSource(data, this.source.width, this.source.height);
      } else {
        this.startRain();
      }
    } else {
      this.renderer.render(this.el.asciiCanvas, this.asciiCtx, data,
        this.source.width, this.source.height, this.settings);
    }

    if (this.comparing) this.renderOriginal();
    this.updateFrameInfo();
  }

  startRain() {
    if (!this.source.type) return;
    const frameIndex = this.player?.currentFrame ?? 0;
    const data = this.source.getImageData(frameIndex);
    if (!data) return;
    this.rain.start(this.el.asciiCanvas, this.asciiCtx, data,
      this.source.width, this.source.height, this.settings);
  }

  updateFrameInfo() {
    const info = this.player?.getFrameInfo() ?? '';
    this.settings.all('frame-info').forEach(el => el.textContent = info);
  }

  // ── Playback ──

  play() {
    this.player?.play();
    this.setPlayPauseLabel('Pause');
    this.hideTransport();
  }

  togglePlayback() {
    if (!this.player) return;
    if (this.player.playing) {
      this.player.pause();
      this.setPlayPauseLabel('Play');
      this.showTransport();
    } else {
      this.play();
    }
  }

  setPlayPauseLabel(text) {
    this.settings.all('play-pause-btn').forEach(b => b.textContent = text);
  }

  showTransport() { this.el.pauseOverlay.classList.add('visible'); }
  hideTransport() { this.el.pauseOverlay.classList.remove('visible'); }

  // ── Compare ──

  toggleCompare() {
    this.comparing = !this.comparing;
    const btn = this.el.compareBtn;

    if (this.comparing) {
      btn.querySelector('.compare-icon').innerHTML = '<svg viewBox="0 0 64 64" width="18" height="18"><rect width="64" height="64" rx="12" fill="#00ff88"/><text x="50%" y="54%" dominant-baseline="middle" text-anchor="middle" font-family="Courier New, monospace" font-weight="700" font-size="36" fill="#1a1a2e">A&gt;</text></svg>';
      btn.querySelector('.compare-label').textContent = 'ASCII view';
      btn.classList.add('active');
      this.el.originalCanvas.style.display = 'block';
      this.el.compareSlider.classList.add('active');
      this.comparePosition = 0.5;
      this.renderOriginal();
      this.updateCompareClip();
    } else {
      btn.querySelector('.compare-icon').textContent = '\u{1F441}\uFE0F';
      btn.querySelector('.compare-label').textContent = 'Split view';
      btn.classList.remove('active');
      this.el.originalCanvas.style.display = 'none';
      this.el.compareSlider.classList.remove('active');
      this.el.asciiCanvas.style.clipPath = '';
    }
  }

  renderOriginal() {
    if (!this.source.type) return;
    const frameIndex = this.player?.currentFrame ?? 0;
    const data = this.source.getImageData(frameIndex);
    if (!data) return;

    const { cellSize, charAspect } = this.settings;
    const vpW = this.el.viewport.clientWidth;
    const vpH = this.el.viewport.clientHeight;
    const { canvasW, canvasH } = this.renderer.getLayout(
      this.source.width, this.source.height, cellSize, charAspect, vpW, vpH);

    const oc = this.el.originalCanvas;
    oc.width = canvasW;
    oc.height = canvasH;

    // Position to match the ASCII canvas
    oc.style.left = this.el.asciiCanvas.style.left;
    oc.style.top = this.el.asciiCanvas.style.top;

    // Draw the source image scaled to fit the canvas
    const tempCanvas = document.createElement('canvas');
    tempCanvas.width = this.source.width;
    tempCanvas.height = this.source.height;
    const tempCtx = tempCanvas.getContext('2d');
    tempCtx.putImageData(data, 0, 0);

    this.originalCtx.drawImage(tempCanvas, 0, 0, canvasW, canvasH);
  }

  updateCompareClip() {
    const canvas = this.el.asciiCanvas;
    const vpRect = this.el.viewport.getBoundingClientRect();
    const canvasRect = canvas.getBoundingClientRect();
    const pct = (this.comparePosition * 100).toFixed(2);

    if (this.compareFlipped) {
      // Original on right, ASCII on left — clip ASCII from the right
      canvas.style.clipPath = `inset(0 ${100 - pct}% 0 0)`;
    } else {
      // Original on left, ASCII on right — clip ASCII from the left
      canvas.style.clipPath = `inset(0 0 0 ${pct}%)`;
    }

    const handleX = canvasRect.left - vpRect.left + canvasRect.width * this.comparePosition;
    this.el.compareHandle.style.left = handleX + 'px';
  }

  // Composite original + ASCII at the current compare split onto a canvas
  compositeCompare(targetCanvas, targetCtx, asciiSource, originalData) {
    const w = asciiSource.width;
    const h = asciiSource.height;
    const splitX = Math.round(w * this.comparePosition);

    targetCanvas.width = w;
    targetCanvas.height = h;

    const tempCanvas = document.createElement('canvas');
    tempCanvas.width = this.source.width;
    tempCanvas.height = this.source.height;
    tempCanvas.getContext('2d').putImageData(originalData, 0, 0);

    if (this.compareFlipped) {
      // ASCII on left, original on right
      targetCtx.save();
      targetCtx.beginPath();
      targetCtx.rect(0, 0, splitX, h);
      targetCtx.clip();
      targetCtx.drawImage(asciiSource, 0, 0);
      targetCtx.restore();

      targetCtx.save();
      targetCtx.beginPath();
      targetCtx.rect(splitX, 0, w - splitX, h);
      targetCtx.clip();
      targetCtx.drawImage(tempCanvas, 0, 0, w, h);
      targetCtx.restore();
    } else {
      // Original on left, ASCII on right
      targetCtx.save();
      targetCtx.beginPath();
      targetCtx.rect(0, 0, splitX, h);
      targetCtx.clip();
      targetCtx.drawImage(tempCanvas, 0, 0, w, h);
      targetCtx.restore();

      targetCtx.save();
      targetCtx.beginPath();
      targetCtx.rect(splitX, 0, w - splitX, h);
      targetCtx.clip();
      targetCtx.drawImage(asciiSource, 0, 0);
      targetCtx.restore();
    }
  }

  // ── Export ──

  async exportVideo(format = 'webm', originalSize = true) {
    if (!this.source.isAnimated && !this.rainMode) return;

    this.exporting = true;
    const wasPlaying = this.player?.playing;
    const rainWasRunning = this.rain.running;
    this.player?.pause();
    this.rain.stop();
    this.hideTransport();

    // UI: show exporting state
    this.settings.all('record-btn').forEach(b => {
      b.textContent = 'Exporting...';
      b.style.background = '#7a0d0d';
      b.style.borderColor = '#a02020';
    });
    // Snapshot what's currently visible — composite if comparing
    if (this.comparing) {
      const frameIndex = this.player?.currentFrame ?? 0;
      const data = this.source.getImageData(frameIndex);
      const snapCanvas = document.createElement('canvas');
      const snapCtx = snapCanvas.getContext('2d');
      this.compositeCompare(snapCanvas, snapCtx, this.el.asciiCanvas, data);
      this.el.recordingSnapshot.src = snapCanvas.toDataURL('image/png');
    } else {
      this.el.recordingSnapshot.src = this.el.asciiCanvas.toDataURL('image/png');
    }
    this.el.recordingLabel.textContent = 'Exporting...';
    this.el.recordingOverlay.classList.add('visible');
    this.el.mobileFooter.classList.remove('open');

    // Disable all controls
    this.settings.setAllDisabled(true);
    ['new-upload-btn', 'download-btn', 'record-btn', 'play-pause-btn']
      .forEach(cls => this.settings.all(cls).forEach(b => b.disabled = true));

    try {
      const comparePos = this.comparing ? this.comparePosition : null;
      const compareFlip = this.comparing ? this.compareFlipped : false;
      const exporter = new Exporter(this.source, this.settings, this.renderer, this.el.viewport, comparePos, compareFlip, this.rainMode, originalSize);
      const blob = await exporter.export(format, pct => {
        this.el.recordingLabel.textContent = `Exporting... ${pct}%`;
      });
      const ext = format === 'gif' ? 'gif' : 'webm';
      downloadBlob(blob, `ascii-art.${ext}`);
    } catch (e) {
      console.error('Export failed:', e);
    }

    // Restore UI
    this.el.recordingOverlay.classList.remove('visible');
    this.el.recordingSnapshot.src = '';
    this.exporting = false;
    this.settings.setAllDisabled(false);
    ['new-upload-btn', 'download-btn', 'play-pause-btn']
      .forEach(cls => this.settings.all(cls).forEach(b => b.disabled = false));
    this.settings.all('record-btn').forEach(b => {
      b.disabled = false;
      b.textContent = 'Export';
      b.style.background = '';
      b.style.borderColor = '';
    });

    if (wasPlaying) this.play();
    if (rainWasRunning) this.startRain();
  }
}

// ── Init ──
new App();
