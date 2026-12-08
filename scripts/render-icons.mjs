#!/usr/bin/env node
// Render Meshly's launcher, website and tray assets. ImageMagick 7 with SVG
// support is a maintainer dependency. The generated PNGs ship with the app.
import { execFileSync } from "node:child_process";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { MESHLY_MARK } from "../src/shared/brand.ts";

const root = resolve(import.meta.dirname, "..");
const { bounds, nodes, path, stroke } = MESHLY_MARK;
const tileColor = "#212528";
const accent = "#78F0AF";

function mark() {
  return [
    `  <path d="${path}" fill="none" stroke="currentColor" stroke-width="${stroke}" stroke-linecap="round" stroke-linejoin="round"/>`,
    ...nodes.map(([cx, cy, r]) => `  <circle cx="${cx}" cy="${cy}" r="${r}" fill="currentColor"/>`),
  ].join("\n");
}

function svg(size, color, { tile = false, badge, scheme = false } = {}) {
  const view = tile ? "0 0 256 256" : `${bounds.x} ${bounds.y} ${bounds.size} ${bounds.size}`;
  return [
    `<svg xmlns="http://www.w3.org/2000/svg" width="${size}" height="${size}" viewBox="${view}">`,
    scheme ? '  <style>.ColorScheme-Text { color:#55595c; } .ColorScheme-NeutralText { color:#a06307; } .ColorScheme-NegativeText { color:#bf3548; }</style>' : null,
    tile ? `  <rect x="7" y="7" width="242" height="242" rx="54" fill="${tileColor}"/>` : null,
    `  <g ${scheme ? 'class="ColorScheme-Text"' : `color="${color}"`}>`,
    mark(),
    "  </g>",
    badge ? `  <circle class="${badge}" cx="206" cy="61" r="17" fill="currentColor"/>` : null,
    "</svg>\n",
  ].filter(Boolean).join("\n");
}

function save(relativePath, body) {
  writeFileSync(join(root, relativePath), body);
}

const temporary = mkdtempSync(join(tmpdir(), "meshly-icons-"));
const sources = {
  launcher: svg(256, accent, { tile: true }),
  white: svg(256, "#ffffff"),
  black: svg(256, "#000000"),
};

function rasterize(key, size, output, { glyph = size, background = "none" } = {}) {
  const source = join(temporary, `${key}.svg`);
  const args = ["-background", "none", "-density", String(Math.max(96, Math.ceil((96 * size * 4) / 256))), source,
    "-filter", "Lanczos", "-resize", `${glyph}x${glyph}`];
  if (glyph !== size) args.push("-gravity", "center", "-extent", `${size}x${size}`);
  if (background !== "none") args.push("-background", background, "-alpha", "remove", "-alpha", "off");
  execFileSync("magick", [...args, "-depth", "8", "-strip", join(root, output)], { stdio: "inherit" });
}

try {
  for (const [key, content] of Object.entries(sources)) writeFileSync(join(temporary, `${key}.svg`), content);
  if (!process.argv.includes("--tray")) {
    save("build/icon.svg", sources.launcher);
    save("website/public/img/icon.svg", sources.launcher);
    rasterize("launcher", 1024, "build/icon.png");
    for (const size of [16, 24, 32, 48, 64, 128, 256, 512, 1024]) {
      rasterize("launcher", size, `build/icons/${size}x${size}.png`);
    }
    rasterize("launcher", 180, "website/public/img/apple-touch-icon.png", { background: tileColor });
  }

  mkdirSync(join(root, "build/tray/png"), { recursive: true });
  save("build/tray/meshly-symbolic.svg", svg(16, "#55595c", { scheme: true }));
  for (const size of [16, 22, 24]) {
    save(`build/tray/meshly-tray-${size}.svg`, svg(size, "#55595c", { scheme: true }));
    for (const [name, badge] of [["warning", "ColorScheme-NeutralText"], ["offline", "ColorScheme-NegativeText"], ["error", "ColorScheme-NegativeText"]]) {
      save(`build/tray/meshly-tray-${name}-${size}.svg`, svg(size, "#55595c", { scheme: true, badge }));
    }
  }
  rasterize("black", 16, "build/tray/meshly-trayTemplate.png");
  rasterize("black", 32, "build/tray/meshly-trayTemplate@2x.png");
  for (const color of ["white", "black"]) {
    for (const [size, glyph] of [[16, 16], [22, 20], [32, 32], [44, 40]]) {
      rasterize(color, size, `build/tray/png/meshly-tray-${color}-${size}.png`, { glyph });
    }
  }
} finally {
  rmSync(temporary, { recursive: true, force: true });
}
