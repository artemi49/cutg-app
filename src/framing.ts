/**
 * Automatischer Zuschnitt fürs Vorher/Nachher-Template.
 *
 * Findet das Gesicht in beiden Bildern (MediaPipe BlazeFace, läuft lokal im
 * Browser) und rahmt das Vorher-Bild so, dass der ganze Kopf mit Haaren im
 * Panel liegt. Das Nachher-Bild wird an Augen und Mund exakt darauf gelegt:
 * gleiche Kopfgröße, gleiche Position – egal wie die KI ihr Bild gerahmt hat.
 */
import { FaceDetector } from "@mediapipe/tasks-vision";
import wasmLoaderPath from "@mediapipe/tasks-vision/vision_wasm_internal.js?url";
import wasmBinaryPath from "@mediapipe/tasks-vision/vision_wasm_internal.wasm?url";
import {
  CANVAS_WIDTH,
  MAX_SCALE,
  MIN_SCALE,
  PANEL_HEIGHT,
  coverScale,
  type BlueprintTransforms,
  type ImageTransform,
} from "./blueprint";

/** Gesichtsbox-Höhe als Anteil der Panelhöhe (Platz für Haare darüber) */
const FACE_HEIGHT = 0.4;
/** Mitte der Gesichtsbox als Anteil der Panelhöhe von oben */
const FACE_CENTER_Y = 0.6;
/** Zwischen diesem Wert und 1 lieber auf 1 runden: keine dünnen Blur-Streifen */
const SNAP_TO_COVER = 0.88;

interface Point {
  x: number;
  y: number;
}

interface Face {
  /** Box in Bildpixeln */
  x: number;
  y: number;
  w: number;
  h: number;
  eyeMid: Point;
  eyeDist: number;
  /** Abstand Augenmitte → Mund */
  eyeMouth: number;
}

export interface AutoFrame extends BlueprintTransforms {
  /** Gesicht im Vorher- bzw. Nachher-Bild gefunden */
  found: { before: boolean; after: boolean };
}

let detectorPromise: Promise<FaceDetector> | null = null;

function getDetector(): Promise<FaceDetector> {
  if (!detectorPromise) {
    detectorPromise = FaceDetector.createFromOptions(
      { wasmLoaderPath, wasmBinaryPath },
      {
        baseOptions: {
          modelAssetPath: "/models/blaze_face_short_range.tflite",
          delegate: "CPU",
        },
        runningMode: "IMAGE",
        minDetectionConfidence: 0.5,
      }
    ).catch((e) => {
      detectorPromise = null; // nächster Versuch lädt neu
      throw e;
    });
  }
  return detectorPromise;
}

/** Größtes Gesicht im Bild, oder null */
function detectFace(detector: FaceDetector, img: HTMLImageElement): Face | null {
  const W = img.naturalWidth || img.width;
  const H = img.naturalHeight || img.height;
  const { detections } = detector.detect(img);
  let best: Face | null = null;
  for (const d of detections) {
    const b = d.boundingBox;
    const k = d.keypoints;
    if (!b || k.length < 4) continue;
    // Reihenfolge BlazeFace: rechtes Auge, linkes Auge, Nasenspitze, Mund, …
    const e1 = { x: k[0].x * W, y: k[0].y * H };
    const e2 = { x: k[1].x * W, y: k[1].y * H };
    const mouth = { x: k[3].x * W, y: k[3].y * H };
    const eyeMid = { x: (e1.x + e2.x) / 2, y: (e1.y + e2.y) / 2 };
    const face: Face = {
      x: b.originX,
      y: b.originY,
      w: b.width,
      h: b.height,
      eyeMid,
      eyeDist: Math.hypot(e1.x - e2.x, e1.y - e2.y),
      eyeMouth: Math.hypot(mouth.x - eyeMid.x, mouth.y - eyeMid.y),
    };
    if (!best || face.w * face.h > best.w * best.h) best = face;
  }
  return best;
}

const size = (img: HTMLImageElement) => ({
  W: img.naturalWidth || img.width,
  H: img.naturalHeight || img.height,
});

const clamp = (v: number, lo: number, hi: number) => Math.max(lo, Math.min(hi, v));

/** Bereich für cx/cy, in dem das Bild das Panel lückenlos füllt (falls möglich) */
function coverRange(drawn: number, panel: number): [number, number] {
  const half = panel / 2 / drawn;
  return half <= 0.5 ? [half, 1 - half] : [1 - half, half];
}

/** Panel-Koordinate (relativ zur Panelmitte) eines Bildpunkts */
function toPanel(p: Point, img: HTMLImageElement, t: ImageTransform): Point {
  const { W, H } = size(img);
  const s = coverScale(img, CANVAS_WIDTH, PANEL_HEIGHT) * t.scale;
  return { x: (p.x - t.cx * W) * s, y: (p.y - t.cy * H) * s };
}

/** Rahmt ein Bild anhand seines Gesichts (oder ohne Gesicht: oben-mittig). */
function frameByFace(img: HTMLImageElement, face: Face | null): ImageTransform {
  const { W, H } = size(img);
  const pw = CANVAS_WIDTH;
  const ph = PANEL_HEIGHT;
  const cs = coverScale(img, pw, ph);

  if (!face) {
    const [lo, hi] = coverRange(H * cs, ph);
    return { scale: 1, cx: 0.5, cy: clamp(0.42, lo, hi) };
  }

  let scale = (FACE_HEIGHT * ph) / face.h / cs;
  if (scale >= SNAP_TO_COVER && scale < 1) scale = 1;
  scale = clamp(scale, MIN_SCALE, MAX_SCALE);
  const s = cs * scale;
  const dw = W * s;
  const dh = H * s;

  let cx = (face.x + face.w / 2) / W;
  let cy = (face.y + face.h / 2) / H - ((FACE_CENTER_Y - 0.5) * ph) / dh;
  // Wenn das Bild breit/hoch genug ist: keine Lücke an den Rändern
  if (dw >= pw) cx = clamp(cx, ...coverRange(dw, pw));
  if (dh >= ph) cy = clamp(cy, ...coverRange(dh, ph));
  return { scale, cx, cy };
}

/** Legt `img` so, dass sein Gesicht exakt auf dem Gesicht von `ref` liegt. */
function alignTo(
  img: HTMLImageElement,
  face: Face,
  ref: HTMLImageElement,
  refFace: Face,
  refT: ImageTransform
): ImageTransform {
  const { W, H } = size(img);
  const sRef = coverScale(ref, CANVAS_WIDTH, PANEL_HEIGHT) * refT.scale;
  const ratio =
    (refFace.eyeDist / face.eyeDist + refFace.eyeMouth / face.eyeMouth) / 2;
  const cs = coverScale(img, CANVAS_WIDTH, PANEL_HEIGHT);
  const scale = clamp((sRef * ratio) / cs, MIN_SCALE, MAX_SCALE);
  const s = cs * scale;
  const target = toPanel(refFace.eyeMid, ref, refT);
  return {
    scale,
    cx: (face.eyeMid.x - target.x / s) / W,
    cy: (face.eyeMid.y - target.y / s) / H,
  };
}

/**
 * Ohne Gesicht im zweiten Bild: annehmen, dass es denselben Inhalt zeigt,
 * mittig auf sein Seitenverhältnis zugeschnitten (so liefert die KI es meist).
 */
function mapByCoverCrop(
  img: HTMLImageElement,
  ref: HTMLImageElement,
  refT: ImageTransform
): ImageTransform {
  const { W, H } = size(img);
  const R = size(ref);
  const aspect = W / H;
  let rw = R.W;
  let rh = R.H;
  if (R.W / R.H > aspect) rw = R.H * aspect;
  else rh = R.W / aspect;
  const ox = (R.W - rw) / 2;
  const oy = (R.H - rh) / 2;
  const sRef = coverScale(ref, CANVAS_WIDTH, PANEL_HEIGHT) * refT.scale;
  const s = (sRef * rw) / W;
  const scale = clamp(s / coverScale(img, CANVAS_WIDTH, PANEL_HEIGHT), MIN_SCALE, MAX_SCALE);
  return {
    scale,
    cx: (refT.cx * R.W - ox) / rw,
    cy: (refT.cy * R.H - oy) / rh,
  };
}

interface Rect {
  x: number;
  y: number;
  w: number;
  h: number;
}

/** Wo das Bild im Panel liegt (wie in blueprint.ts) */
function rectOf(img: HTMLImageElement, t: ImageTransform): Rect {
  const { W, H } = size(img);
  const s = coverScale(img, CANVAS_WIDTH, PANEL_HEIGHT) * t.scale;
  return { x: CANVAS_WIDTH / 2 - t.cx * W * s, y: PANEL_HEIGHT / 2 - t.cy * H * s, w: W * s, h: H * s };
}

/** Fläche, die beide Bilder gemeinsam abdecken (ungeschnitten, Panel-Koordinaten) */
function commonRect(
  b: HTMLImageElement,
  tb: ImageTransform,
  a: HTMLImageElement,
  ta: ImageTransform
): Rect {
  const rb = rectOf(b, tb);
  const ra = rectOf(a, ta);
  const x = Math.max(rb.x, ra.x);
  const y = Math.max(rb.y, ra.y);
  return {
    x,
    y,
    w: Math.min(rb.x + rb.w, ra.x + ra.w) - x,
    h: Math.min(rb.y + rb.h, ra.y + ra.h) - y,
  };
}

/** Zoomt um den Panelpunkt q (der Bildpunkt dort bleibt stehen) */
function zoomAbout(img: HTMLImageElement, t: ImageTransform, q: Point, k: number): ImageTransform {
  const r = rectOf(img, t);
  const scale = t.scale * k;
  const u = (q.x - r.x) / r.w;
  const v = (q.y - r.y) / r.h;
  return {
    scale,
    cx: u - (q.x - CANVAS_WIDTH / 2) / (r.w * k),
    cy: v - (q.y - PANEL_HEIGHT / 2) / (r.h * k),
  };
}

/** Verschiebt das Bild im Panel um (dx, dy) logische Pixel */
function shift(img: HTMLImageElement, t: ImageTransform, dx: number, dy: number): ImageTransform {
  const r = rectOf(img, t);
  return { ...t, cx: t.cx - dx / r.w, cy: t.cy - dy / r.h };
}

/** Versatz, damit [start, start+len] den Bereich [0, panel] abdeckt (max. 20 %) */
function coverShift(start: number, len: number, panel: number): number {
  if (len < panel - 0.5) return 0;
  let d = 0;
  if (start > 0) d = -start;
  else if (start + len < panel) d = panel - (start + len);
  return Math.abs(d) <= 0.2 * panel ? d : 0;
}

/**
 * Kleine Lücken (Blur-Streifen) vermeiden: wenn die gemeinsame Fläche das
 * Panel fast füllt, beide Bilder gleich stark leicht vergrößern und/oder
 * gleich weit verschieben – die Gesichter bleiben deckungsgleich.
 */
function fillGaps(
  b: HTMLImageElement,
  tb: ImageTransform,
  a: HTMLImageElement,
  ta: ImageTransform,
  q: Point
): [ImageTransform, ImageTransform] {
  const pw = CANVAS_WIDTH;
  const ph = PANEL_HEIGHT;
  let c = commonRect(b, tb, a, ta);
  if (c.w <= 1 || c.h <= 1) return [tb, ta];
  const kx = c.w < pw - 0.5 && c.w >= 0.85 * pw ? pw / c.w : 1;
  const ky = c.h < ph - 0.5 && c.h >= 0.78 * ph ? ph / c.h : 1;
  const k = Math.max(kx, ky);
  if (k > 1 && Math.max(tb.scale, ta.scale) * k <= MAX_SCALE) {
    tb = zoomAbout(b, tb, q, k);
    ta = zoomAbout(a, ta, q, k);
    c = commonRect(b, tb, a, ta);
  }
  const dx = coverShift(c.x, c.w, pw);
  const dy = coverShift(c.y, c.h, ph);
  if (dx || dy) {
    tb = shift(b, tb, dx, dy);
    ta = shift(a, ta, dx, dy);
  }
  return [tb, ta];
}

/** Berechnet Zuschnitt für Vorher und Nachher. Wirft nie: im Zweifel Standard. */
export async function autoFrame(
  before: HTMLImageElement,
  after: HTMLImageElement
): Promise<AutoFrame> {
  let fb: Face | null = null;
  let fa: Face | null = null;
  try {
    const detector = await getDetector();
    fb = detectFace(detector, before);
    fa = detectFace(detector, after);
  } catch (e) {
    console.warn("Gesichtserkennung nicht verfügbar", e);
  }

  let tb: ImageTransform;
  let ta: ImageTransform;
  if (fb) {
    tb = frameByFace(before, fb);
    ta = fa ? alignTo(after, fa, before, fb, tb) : mapByCoverCrop(after, before, tb);
    const p = toPanel(fb.eyeMid, before, tb);
    [tb, ta] = fillGaps(before, tb, after, ta, {
      x: CANVAS_WIDTH / 2 + p.x,
      y: PANEL_HEIGHT / 2 + p.y,
    });
  } else if (fa) {
    ta = frameByFace(after, fa);
    tb = mapByCoverCrop(before, after, ta);
  } else {
    tb = frameByFace(before, null);
    ta = mapByCoverCrop(after, before, tb);
  }
  return { before: tb, after: ta, found: { before: !!fb, after: !!fa } };
}
