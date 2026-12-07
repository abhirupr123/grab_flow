import { spawnSync } from "node:child_process";
import { mkdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";

const castPath = "docs/demo.cast.txt";
const svgPath = "docs/demo.svg";
const gifPath = "docs/demo.gif";

const entry = process.argv[1]?.replaceAll("\\", "/") ?? "";
const invoked = entry.endsWith("/demo/cast.ts") || entry.endsWith("/demo/cast.js");
const check = process.argv.includes("--check");

if (invoked) main();

function main(): void {
const red = capture(["--mode", "buggy"]);
const green = capture(["--mode", "fixed"]);
const cast = [
  "$ npm run demo:red",
  normalize(red).trimEnd(),
  "",
  "$ npm run demo:green",
  normalize(green).trimEnd(),
  "",
].join("\n");

const svg = renderSvg(cast);
if (check) {
  const previousCast = readFileSync(castPath, "utf8");
  const previousSvg = readFileSync(svgPath, "utf8");
  if (previousCast !== cast || previousSvg !== svg) {
    process.stderr.write(
      "docs/demo.svg is stale. Run npm run demo:cast and commit docs/demo.svg, docs/demo.cast.txt, and docs/demo.gif.\n",
    );
    process.exit(1);
  }
  process.stdout.write("demo cast matches docs/demo.svg\n");
  process.exit(0);
}

mkdirSync(dirname(svgPath), { recursive: true });
writeFileSync(castPath, cast);
writeFileSync(svgPath, svg);
writeGif(cast);
process.stdout.write(`wrote ${svgPath} and ${gifPath}\n`);
}

function capture(args: string[]): string {
  const result = spawnSync(process.execPath, ["--import", "tsx", "src/demo/run.ts", ...args], {
    encoding: "utf8",
    env: { ...process.env, NO_COLOR: "1" },
  });
  if (result.status !== 0) {
    process.stderr.write(result.stderr || result.stdout);
    process.exit(result.status ?? 1);
  }
  return result.stdout;
}

function normalize(text: string): string {
  return text
    .replaceAll(/\r/g, "")
    .replaceAll(/127\.0\.0\.1:\d+/g, "127.0.0.1:9")
    .replaceAll(/\batt_[0-9a-f]+\b/g, "att_0123456789abcdef")
    .replaceAll(/\border_[0-9a-f]+\b/g, "order_0123456789abcdef")
    .replaceAll(/\bpay_[0-9a-f]+\b/g, "pay_0123456789abcdef")
    .replaceAll(/  \d+ms$/gm, "");
}

function renderSvg(text: string, size?: { width: number; height: number }): string {
  const lines = text.split("\n");
  const fontSize = 13;
  const lineHeight = 18;
  const padX = 16;
  const chrome = 36;
  const width = size?.width ?? Math.max(760, Math.ceil(Math.max(...lines.map((line) => line.length)) * 7.8) + padX * 2);
  const height = size?.height ?? chrome + lines.length * lineHeight + 16;
  const body = lines
    .map((line, index) => {
      const y = chrome + 16 + index * lineHeight;
      return `<text x="${padX}" y="${y}" fill="${fillFor(line)}" font-size="${fontSize}">${escapeXml(line) || " "}</text>`;
    })
    .join("\n");
  return `<?xml version="1.0" encoding="UTF-8"?>
<svg xmlns="http://www.w3.org/2000/svg" width="${width}" height="${height}" viewBox="0 0 ${width} ${height}" role="img" aria-label="Terminal recording of npm run demo:red then npm run demo:green">
  <rect width="${width}" height="${height}" rx="10" fill="#0d1117"/>
  <circle cx="20" cy="18" r="6" fill="#ff5f56"/>
  <circle cx="40" cy="18" r="6" fill="#ffbd2e"/>
  <circle cx="60" cy="18" r="6" fill="#27c93f"/>
  <text x="${width / 2}" y="23" fill="#8b949e" font-size="12" text-anchor="middle" font-family="ui-monospace, SFMono-Regular, Menlo, Consolas, monospace">shipcert demo</text>
  <g font-family="ui-monospace, SFMono-Regular, Menlo, Consolas, monospace">
${body}
  </g>
</svg>
`;
}

function fillFor(line: string): string {
  if (line.startsWith("$ ")) return "#79c0ff";
  if (line.includes("FAIL")) return "#ff7b72";
  if (line.includes("PASS") || line.startsWith("Demo check: green")) return "#3fb950";
  if (line.startsWith("Demo check: red")) return "#ffa657";
  return "#c9d1d9";
}

function escapeXml(value: string): string {
  return value
    .replaceAll("&", "&amp;")
    .replaceAll("<", "&lt;")
    .replaceAll(">", "&gt;");
}

function writeGif(text: string): void {
  const parts = text.split("\n\n$ ");
  const scenes = parts.map((part, index) => (index === 0 ? part : `$ ${part}`));
  const dir = join(tmpdir(), "shipcert-cast-frames");
  rmSync(dir, { recursive: true, force: true });
  mkdirSync(dir, { recursive: true });
  const sized = scenes.map((scene) => renderSvg(`${scene}\n`));
  const width = Math.max(...sized.map((scene) => Number(/width="(\d+)"/u.exec(scene)?.[1] ?? 0)));
  const height = Math.max(...sized.map((scene) => Number(/height="(\d+)"/u.exec(scene)?.[1] ?? 0)));
  scenes.forEach((scene, index) => {
    writeFileSync(join(dir, `frame-${index + 1}.svg`), renderSvg(`${scene}\n`, { width, height }));
  });
  const palette = spawnSync(
    "ffmpeg",
    ["-y", "-hide_banner", "-loglevel", "error", "-i", join(dir, "frame-%d.svg"), "-vf", "palettegen=stats_mode=diff", join(dir, "palette.png")],
    { encoding: "utf8" },
  );
  if (palette.status !== 0) {
    process.stderr.write(palette.stderr || "ffmpeg is required to write docs/demo.gif\n");
    process.exit(palette.status ?? 1);
  }
  const gif = spawnSync(
    "ffmpeg",
    [
      "-y",
      "-hide_banner",
      "-loglevel",
      "error",
      "-framerate",
      "1/3",
      "-i",
      join(dir, "frame-%d.svg"),
      "-i",
      join(dir, "palette.png"),
      "-lavfi",
      "paletteuse",
      "-loop",
      "0",
      gifPath,
    ],
    { encoding: "utf8" },
  );
  if (gif.status !== 0) {
    process.stderr.write(gif.stderr || "ffmpeg could not write the gif\n");
    process.exit(gif.status ?? 1);
  }
}
