import { closeSync, openSync, readSync, writeSync } from "node:fs";
import {
  annotationAt,
  annotationChangeRegion,
  commitImageState,
  createImageHistory,
  detectMediaKindSync,
  getExportRanges,
  imageDocumentChanged,
  matchKeybind,
  parseImageDocumentState,
  parseVideoDocumentState,
  planVideoExport,
  redoImageState,
  sameAnnotationControls,
  sourceToOutputTime,
  splitVideoAtTime,
  undoImageState,
  createInitialVideoState,
  type ImageAnnotation,
  type ImageDocumentState,
  type KeyInput,
  type VideoDocumentState,
} from "../src/index";

// Seeded inputs: every run times the same work, and the checksum proves outputs are unchanged.
function rng(seed: number): () => number {
  let a = seed >>> 0;
  return () => {
    a = (a + 0x6d2b79f5) >>> 0;
    let t = a;
    t = Math.imul(t ^ (t >>> 15), t | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

const rand = rng(20261129);
const pt = () => ({ x: rand(), y: rand() });
const rect = () => ({
  x: rand() * 0.8,
  y: rand() * 0.8,
  width: 0.05 + rand() * 0.15,
  height: 0.05 + rand() * 0.15,
});

function annotation(i: number): ImageAnnotation {
  const base = { id: `a${i}`, color: "#ff3b30", size: 0.002 + rand() * 0.01 };
  switch (i % 6) {
    case 0:
    case 1:
      return {
        ...base,
        kind: i % 6 === 0 ? "pen" : "highlighter",
        points: Array.from({ length: 60 }, pt),
      };
    case 2:
      return { ...base, kind: "arrow", from: pt(), to: pt() };
    case 3:
      return { ...base, kind: "rectangle", rect: rect() };
    case 4:
      return { ...base, kind: "text", at: pt(), text: `Label number ${i}\nsecond line` };
    default:
      return {
        id: `a${i}`,
        kind: "image",
        assetId: `asset${i}`,
        rect: rect(),
        naturalWidth: 800,
        naturalHeight: 600,
        radius: 4,
        crop: { x: 0.1, y: 0.1, width: 0.8, height: 0.8 },
      };
  }
}

const source = { width: 3024, height: 1964 };
const history0 = createImageHistory(source);
const annotations = Array.from({ length: 240 }, (_, i) => annotation(i));
const doc: ImageDocumentState = {
  ...history0.present,
  tool: "select",
  rotation: 90,
  flipX: true,
  crop: { x: 0.05, y: 0.05, width: 0.9, height: 0.9 },
  annotations,
  redactions: Array.from({ length: 30 }, (_, i) => ({
    id: `r${i}`,
    rect: rect(),
    style: "blur" as const,
    intensity: 0.6,
  })),
  selectedAnnotationId: "a7",
};
const stored = JSON.parse(JSON.stringify(doc)) as unknown;
const assetIds = new Set(annotations.filter((a) => a.kind === "image").map((a) => a.assetId));
const hitContext = { source, geometry: doc, view: { width: 1400, height: 900 } };
const points = Array.from({ length: 400 }, pt);

let video: VideoDocumentState = {
  ...createInitialVideoState(600),
  speed: 1.5,
  volume: 0.8,
  fadeIn: 1,
  fadeOut: 1,
};
for (let i = 0; i < 300; i += 1) {
  video = {
    ...video,
    segments: splitVideoAtTime({ segments: video.segments, time: rand() * 600, newId: `s${i}` }),
  };
}
video = {
  ...video,
  segments: video.segments.map((s, i) =>
    i % 5 === 0 ? { ...s, deleted: true } : i % 7 === 0 ? { ...s, speed: 2, volume: 0.5 } : s,
  ),
};
const storedVideo = JSON.parse(JSON.stringify(video)) as unknown;

const keys: KeyInput[] = [
  "v",
  "p",
  "z",
  "Z",
  "ArrowLeft",
  " ",
  "?",
  "Delete",
  "Escape",
  "q",
  "1",
  "s",
  "Backspace",
].map((key, i) => ({
  key,
  metaKey: i % 4 === 0,
  ctrlKey: false,
  shiftKey: i % 3 === 0,
  altKey: false,
}));
const files = ["a.png", "b.JPG", "c.mov", "d.txt", "e", "f.webm", "g.svg"].map((name, i) => ({
  name,
  type: i % 2 === 0 ? "" : "image/png; x=1",
  size: 10,
}));

let checksum = 0;
const mix = (value: unknown) => {
  const text = typeof value === "string" ? value : (JSON.stringify(value) ?? "u");
  for (let i = 0; i < text.length; i += 1)
    checksum = Math.imul(checksum ^ text.charCodeAt(i), 16777619) >>> 0;
};

const workloads: Record<string, () => void> = {
  restoreImage: () => {
    for (let i = 0; i < 6; i += 1)
      mix(
        i === 0
          ? parseImageDocumentState(stored, assetIds)
          : parseImageDocumentState(stored, assetIds) === null,
      );
  },
  restoreVideo: () => {
    for (let i = 0; i < 40; i += 1)
      mix(
        i === 0
          ? parseVideoDocumentState(storedVideo, 600)
          : parseVideoDocumentState(storedVideo, 600) === null,
      );
  },
  hitTest: () => {
    for (const point of points)
      mix(annotationAt({ annotations, point, context: hitContext })?.id ?? "-");
  },
  history: () => {
    let h = { ...history0, present: doc };
    for (let i = 0; i < 1600; i += 1) {
      const a = annotations[i % annotations.length]!;
      const next = {
        ...h.present,
        annotations: h.present.annotations.map((x) => (x === a ? { ...a } : x)),
      };
      h = commitImageState(h, next);
      if (i % 3 === 0) h = undoImageState(h);
      if (i % 9 === 0) h = redoImageState(h);
      mix(imageDocumentChanged(h.present, doc));
    }
    mix(h.past.length);
  },
  repaintRegion: () => {
    for (let i = 0; i < 400; i += 1) {
      const index = (i * 37) % annotations.length;
      const after = annotations.map((a, j) => (j === index ? { ...a } : a));
      mix(
        annotationChangeRegion({
          before: annotations,
          after,
          redacted: true,
          footprint: () => ({ x: index, y: 1, width: 10, height: 10 }),
        }),
      );
      mix(sameAnnotationControls(doc, { ...doc, annotations: after }));
    }
  },
  keys: () => {
    for (let i = 0; i < 2000; i += 1)
      mix(matchKeybind(keys[i % keys.length]!, i % 2 === 0 ? "image" : "video") ?? "-");
  },
  files: () => {
    for (let i = 0; i < 20000; i += 1) mix(detectMediaKindSync(files[i % files.length]!) ?? "-");
  },
  videoExport: () => {
    for (let i = 0; i < 40; i += 1) {
      const plan = planVideoExport({ state: video, frame: { width: 1920, height: 1080 } });
      mix(plan.kind);
      const ranges = getExportRanges(video);
      for (let t = 0; t < 600; t += 3) mix(sourceToOutputTime(ranges, t));
    }
  },
};

// Runs one workload (argv[2]) and counts only its timed reps: perf stat starts with counters
// off and this process switches them on and off through perf's control FIFO.
const name = process.argv[2] ?? "";
if (name === "--list") {
  process.stdout.write(`${Object.keys(workloads).join("\n")}\n`);
  process.exit(0);
}
const run = workloads[name];
if (run === undefined)
  throw new Error(`unknown workload ${name}; one of ${Object.keys(workloads).join(" ")}`);
const control = process.env.PERF_CTL;
const ack = process.env.PERF_ACK;
const perf = (command: string) => {
  if (control === undefined || ack === undefined) return;
  const ctl = openSync(control, "w");
  const reply = openSync(ack, "r");
  writeSync(ctl, `${command}\n`);
  readSync(reply, Buffer.alloc(8), 0, 8, null);
  closeSync(ctl);
  closeSync(reply);
};
for (let i = 0; i < 20; i += 1) run();
perf("enable");
for (let i = 0; i < 20; i += 1) run();
perf("disable");
process.stdout.write(`checksum ${name} ${checksum}\n`);
