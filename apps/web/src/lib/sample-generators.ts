/**
 * Local sample files so a first-time visitor can try every editor without uploading anything.
 * Everything here runs in the browser; nothing is fetched.
 */
import { createCanvas, ensureFonts, MONO_FONT, panel, UI_FONT } from "./sample-video";

const SAMPLE_API_TOKEN = "sk_demo_98a7f6e5d4c3b2a1f0e9d8c7b6a5";
const SAMPLE_EMAIL = "alex@acme.dev";

/** Sample artwork palette, taken from the Alloy theme's dark-mode colors. */
const ALLOY = {
  canvas: "#171719",
  panel: "#202023",
  raised: "#2a2a2e",
  line: "#3b3b40",
  muted: "#80808a",
  text: "#e8e8ed",
  bright: "#fafafa",
  brand: "#d5adff",
  brandDeep: "#9974b8",
  sage: "#94b8a4",
  clay: "#c6a492",
  ok: "#8fd5ad",
  warn: "#e5c279",
  error: "#f49fa5",
} as const;

function text(
  ctx: CanvasRenderingContext2D,
  value: string,
  x: number,
  y: number,
  style: { size: number; color: string; weight?: number; mono?: boolean; align?: CanvasTextAlign },
): void {
  ctx.font = `${style.weight ?? 400} ${style.size}px ${style.mono === true ? MONO_FONT : UI_FONT}`;
  ctx.fillStyle = style.color;
  ctx.textAlign = style.align ?? "left";
  ctx.textBaseline = "alphabetic";
  ctx.fillText(value, x, y);
}

function canvasToBlob(canvas: HTMLCanvasElement, type: string): Promise<Blob> {
  return new Promise((resolve, reject) => {
    canvas.toBlob((blob) => {
      if (blob === null) reject(new Error("Could not encode the sample image."));
      else resolve(blob);
    }, type);
  });
}

// ---------------------------------------------------------------------------
// Image: a developer dashboard with a live API key and an email to crop and redact.

export async function createSampleImageFile(): Promise<File> {
  await ensureFonts([`500 16px ${UI_FONT}`, `600 16px ${UI_FONT}`, `400 16px ${MONO_FONT}`]);
  const W = 1600;
  const H = 1000;
  const { canvas, ctx } = createCanvas(W, H);

  // Window
  ctx.fillStyle = "#0f0f11";
  ctx.fillRect(0, 0, W, H);
  panel(ctx, 0, 0, W, 52, 0, ALLOY.panel);
  ["#f49fa5", "#e5c279", "#8fd5ad"].forEach((color, i) => {
    ctx.beginPath();
    ctx.arc(28 + i * 22, 26, 6.5, 0, Math.PI * 2);
    ctx.fillStyle = color;
    ctx.fill();
  });
  panel(ctx, 520, 12, 560, 28, 8, ALLOY.raised);
  text(ctx, "dashboard.acme.dev/settings/api-keys", 800, 31, {
    size: 14,
    color: ALLOY.muted,
    align: "center",
  });

  // Sidebar
  ctx.fillStyle = "#141416";
  ctx.fillRect(0, 52, 260, H - 52);
  panel(ctx, 24, 80, 32, 32, 8, ALLOY.brand);
  text(ctx, "A", 40, 102, { size: 17, color: ALLOY.canvas, weight: 600, align: "center" });
  text(ctx, "Acme Cloud", 68, 102, { size: 17, color: ALLOY.bright, weight: 600 });
  const nav = ["Overview", "Deployments", "Logs", "API keys", "Webhooks", "Billing", "Team"];
  nav.forEach((item, i) => {
    const y = 160 + i * 44;
    if (item === "API keys") {
      panel(ctx, 16, y - 26, 228, 38, 8, ALLOY.raised);
      ctx.fillStyle = ALLOY.brand;
      ctx.fillRect(16, y - 26, 3, 38);
    }
    text(ctx, item, 36, y, {
      size: 15,
      color: item === "API keys" ? ALLOY.bright : ALLOY.muted,
      weight: item === "API keys" ? 500 : 400,
    });
  });
  panel(ctx, 16, H - 84, 228, 60, 10, ALLOY.panel);
  ctx.beginPath();
  ctx.arc(46, H - 54, 16, 0, Math.PI * 2);
  ctx.fillStyle = ALLOY.sage;
  ctx.fill();
  text(ctx, "AK", 46, H - 49, { size: 12, color: ALLOY.canvas, weight: 600, align: "center" });
  text(ctx, "Alex Kim", 72, H - 59, { size: 14, color: ALLOY.text, weight: 500 });
  text(ctx, SAMPLE_EMAIL, 72, H - 39, { size: 13, color: ALLOY.muted });

  // Header
  text(ctx, "API keys", 300, 120, { size: 30, color: ALLOY.bright, weight: 600 });
  text(
    ctx,
    "Secret keys can read and write every resource in the production workspace.",
    300,
    150,
    {
      size: 15,
      color: ALLOY.muted,
    },
  );
  panel(ctx, 1404, 88, 160, 40, 8, ALLOY.brand);
  text(ctx, "+ Create key", 1484, 114, {
    size: 15,
    color: ALLOY.canvas,
    weight: 600,
    align: "center",
  });

  // Stats row
  const stats: Array<[string, string, string]> = [
    ["Requests (24h)", "1,284,903", ALLOY.ok],
    ["Error rate", "0.42%", ALLOY.warn],
    ["p95 latency", "182 ms", ALLOY.brand],
    ["Active keys", "4", ALLOY.sage],
  ];
  stats.forEach(([label, value, color], i) => {
    const x = 300 + i * 318;
    panel(ctx, x, 180, 300, 112, 12, ALLOY.panel, ALLOY.line);
    text(ctx, label, x + 20, 214, { size: 14, color: ALLOY.muted });
    text(ctx, value, x + 20, 258, { size: 30, color: ALLOY.bright, weight: 600 });
    for (let b = 0; b < 14; b++) {
      const h = 10 + ((Math.sin(b * 1.7 + i) + 1) / 2) * 34;
      ctx.fillStyle = color;
      ctx.globalAlpha = 0.35 + (b / 14) * 0.65;
      ctx.fillRect(x + 168 + b * 9, 272 - h, 5, h);
    }
    ctx.globalAlpha = 1;
  });

  // Keys table
  panel(ctx, 300, 316, 1264, 300, 12, ALLOY.panel, ALLOY.line);
  const cols = [324, 560, 1140, 1330];
  ["NAME", "SECRET KEY", "CREATED", "LAST USED"].forEach((h, i) => {
    text(ctx, h, cols[i] ?? 0, 352, { size: 12, color: ALLOY.muted, weight: 600 });
  });
  ctx.fillStyle = ALLOY.line;
  ctx.fillRect(300, 368, 1264, 1);
  const rows: Array<[string, string, string, string, boolean]> = [
    ["Production", SAMPLE_API_TOKEN, "Mar 02, 2026", "2 min ago", true],
    ["Staging", "sk_test_••••••••••••••••4f1c", "Jan 18, 2026", "1 hour ago", false],
    ["CI deploy bot", "sk_live_••••••••••••••••9e0a", "Dec 04, 2025", "Yesterday", false],
    ["Analytics export", "rk_live_••••••••••••••••77b2", "Nov 11, 2025", "6 days ago", false],
  ];
  rows.forEach(([name, key, created, used, revealed], i) => {
    const y = 412 + i * 54;
    if (revealed) {
      panel(ctx, 310, y - 30, 1244, 46, 8, "#2b2236");
    }
    text(ctx, name, cols[0] ?? 0, y, { size: 15, color: ALLOY.text, weight: 500 });
    text(ctx, key, cols[1] ?? 0, y, {
      size: 15,
      color: revealed ? ALLOY.brand : ALLOY.muted,
      mono: true,
    });
    text(ctx, created, cols[2] ?? 0, y, { size: 14, color: ALLOY.muted });
    text(ctx, used, cols[3] ?? 0, y, { size: 14, color: ALLOY.muted });
  });

  // Terminal
  panel(ctx, 300, 640, 1264, 330, 12, "#0b0b0d", ALLOY.line);
  text(ctx, "zsh — alex@acme-mbp", 932, 668, { size: 13, color: ALLOY.muted, align: "center" });
  const lines: Array<[string, string]> = [
    ["$ ", `export ACME_SECRET_KEY=${SAMPLE_API_TOKEN}`],
    ["$ ", `curl https://api.acme.dev/v1/charges -u $ACME_SECRET_KEY: -d amount=4900`],
    ["", "{"],
    ["", `  "id": "ch_3PqL9x2eZvKYlo2C",`],
    ["", `  "amount": 4900,`],
    ["", `  "receipt_email": "${SAMPLE_EMAIL}",`],
    ["", `  "status": "succeeded"`],
    ["", "}"],
  ];
  lines.forEach(([prompt, line], i) => {
    const y = 712 + i * 30;
    if (prompt !== "") text(ctx, prompt, 328, y, { size: 16, color: ALLOY.ok, mono: true });
    text(ctx, line, prompt === "" ? 328 : 350, y, {
      size: 16,
      color: i < 2 ? ALLOY.text : ALLOY.sage,
      mono: true,
    });
  });
  ctx.fillStyle = ALLOY.brand;
  ctx.fillRect(350, 712 + lines.length * 30 - 16, 10, 20);

  const blob = await canvasToBlob(canvas, "image/png");
  return new File([blob], "sample-dashboard.png", { type: "image/png", lastModified: Date.now() });
}

// ---------------------------------------------------------------------------
// Video: see sample-video.ts.

export { createSampleVideoFile } from "./sample-video";
