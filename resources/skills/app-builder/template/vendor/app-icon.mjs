/* 生成物，别手改：scripts/build-app-icon.mjs 打自 src/shared/icon-mark.ts。用法：appIcon({ hue, glyph }) 或 appIcon({ hue, draw }) */

// src/shared/agent-mark-catalog.ts
var ACCESSORY_IDS = [
  "none",
  "scarf",
  "question",
  "palette",
  "briefcase",
  "headphones",
  "glasses",
  "gradcap",
  "chefhat",
  "hardhat",
  "stetho",
  "coffee",
  "pencil",
  "magnifier",
  "wrench",
  "crown",
  "bowtie",
  "antenna",
  "catears",
  "flower",
  "note",
  "badge"
];
var MARK_HUES = ["ink", "red", "blue", "amber", "slate", "teal", "sage", "plum", "rose"];
var MARK_SHAPES = ["square", "circle", "drop", "hexagon", "cloud", "triangle"];
var TEAM_ACCESSORY = "badge";
var TEAM_SHAPE = "hexagon";
var VIVID_HUES = MARK_HUES.filter((h) => h !== "ink");
var PAL_ACCESSORIES = ACCESSORY_IDS.filter((a) => a !== "none" && a !== TEAM_ACCESSORY);
var PAL_SHAPES = MARK_SHAPES.filter((s) => s !== TEAM_SHAPE);

// src/shared/icon-mark.ts
var ICON_HUES = MARK_HUES;
var ICON_HUE_HEX = {
  ink: "#171714",
  red: "#C1543C",
  blue: "#4A72A8",
  amber: "#B8873F",
  slate: "#5B6B78",
  teal: "#3E7A75",
  sage: "#6F864F",
  plum: "#7A5273",
  rose: "#C4739A"
};
var ICON_HUE_HEX_DARK = {
  ink: "#F2F6F9",
  red: "#E08265",
  blue: "#7FA8DC",
  amber: "#DDB165",
  slate: "#93A5B2",
  teal: "#6FB3AC",
  sage: "#A8BB87",
  plum: "#B48EAE",
  rose: "#E0A0BE"
};
var ICON_VIEW = 24;
var STROKE_WIDTH = 1.5;
var p = (d) => `<path d="${d}"/>`;
var c = (cx, cy, r) => `<circle cx="${cx}" cy="${cy}" r="${r}"/>`;
var ICON_GLYPHS = {
  // 清单、记录
  list: [p("M9.5 7H19M9.5 12H19M9.5 17H19"), c(5.2, 7, 0.9) + c(5.2, 12, 0.9) + c(5.2, 17, 0.9)],
  check: [c(12, 12, 8.5), p("M8.2 12.3l2.7 2.7 5-5.3")],
  calendar: [p("M4.5 6h15v14h-15zM4.5 10.5h15"), p("M8.5 3.5v4M15.5 3.5v4")],
  clock: [c(12, 12, 8.5), p("M12 7.5V12l3 2")],
  bookmark: [p("M7 4h10v16l-5-4-5 4z"), p("M10 8.5h4")],
  heart: ["", p("M12 19.5S4 14.5 4 9.3A4.3 4.3 0 0 1 12 7a4.3 4.3 0 0 1 8 2.3c0 5.2-8 10.2-8 10.2z")],
  star: ["", p("M12 4l2.4 5 5.6.7-4.1 3.8 1.1 5.5-5-2.8-5 2.8 1.1-5.5L4 9.7 9.6 9z")],
  wallet: [p("M4 7.5h14.5a1.5 1.5 0 0 1 1.5 1.5v9a1.5 1.5 0 0 1-1.5 1.5h-13A1.5 1.5 0 0 1 4 18zM4 7.5V6a1.5 1.5 0 0 1 1.5-1.5H16"), c(15.8, 13.5, 1.1)],
  chart: [p("M4 20h16"), p("M7 16v-4M12 16V7M17 16v-6")],
  timer: [c(12, 13.5, 7) + p("M9.5 3.5h5"), p("M12 10v3.5l2.2 1.5")],
  // 文档
  doc: [p("M6 3.5h8l4 4v13H6zM14 3.5v4h4"), p("M9 12.5h6M9 16.5h6")],
  pages: [p("M9 3.5h7l4 4V17H9zM16 3.5v4h4M5 7.5v13h10"), p("M12 10.5h5M12 13.5h5")],
  pencil: [p("M5 15.5L16.5 4a2.1 2.1 0 0 1 3 3L8 18.5M14.5 6l3 3"), p("M5 15.5L4 20l4-1.5z")],
  table: [p("M4 5h16v14H4zM4 14.5h16M10 5v14"), p("M4 10h16")],
  slides: [p("M3 4.5h18M5 4.5v9.5a1 1 0 0 0 1 1h12a1 1 0 0 0 1-1V4.5M12 15v3M8.5 21l3.5-3 3.5 3"), p("M8.8 11.5l2.3-2.4 1.9 1.8 2.3-2.5")],
  stage: [p("M4 5h16v11H4zM8 20h8"), p("M10.5 8.2v4.6l3.8-2.3z")],
  book: [p("M4 5.5c2.5-1 5.5-1 8 .5 2.5-1.5 5.5-1.5 8-.5v13c-2.5-1-5.5-1-8 .5-2.5-1.5-5.5-1.5-8-.5z"), p("M12 6v13")],
  mail: [p("M3.5 6h17v12h-17z"), p("M3.5 7l8.5 6.5L20.5 7")],
  megaphone: [p("M4 10h4l8-4.5v13L8 14H4zM8 14v5h2.5v-3.6"), p("M19 9.5a3.5 3.5 0 0 1 0 5")],
  brochure: [p("M4 6l5.3-2 5.4 2L20 4v14l-5.3 2-5.4-2L4 20z"), p("M9.3 4v14M14.7 6v14")],
  // 设计
  layout: [p("M4 5h16v14H4z"), p("M4 9.5h16M9.5 9.5V19")],
  frame: [p("M4 8V5a1 1 0 0 1 1-1h3M16 4h3a1 1 0 0 1 1 1v3M20 16v3a1 1 0 0 1-1 1h-3M8 20H5a1 1 0 0 1-1-1v-3"), p("M9 9l6 6M15 9l-6 6")],
  swatches: [c(9, 9, 5) + c(15, 9, 5), c(12, 14.5, 5)],
  shapes: [c(7.5, 16.5, 3.5) + '<rect x="13" y="13" width="7" height="7" rx="1"/>', p("M12 3.5l4 7H8z")],
  gem: [p("M6 4h12l3 5-9 11L3 9z"), p("M3 9h18M9 4l3 5 3-5")],
  phone: [p("M8 3h8a1.5 1.5 0 0 1 1.5 1.5v15A1.5 1.5 0 0 1 16 21H8a1.5 1.5 0 0 1-1.5-1.5v-15A1.5 1.5 0 0 1 8 3z"), p("M10.5 17.5h3")],
  window: [p("M4 5h16v14H4zM4 9.5h16"), c(7, 7.2, 0.8) + c(9.8, 7.2, 0.8) + p("M8 13.5h5")],
  blocks: [p("M4 13h7v7H4zM13 13h7v7h-7z"), p("M8.5 4h7v7h-7z")],
  motion: [p("M3 19.5h18"), p("M3 11c3-8 6-8 9 0s6 8 9 0")],
  cube: [p("M12 3l7.8 4.5v9L12 21l-7.8-4.5v-9z"), p("M4.2 7.5L12 12l7.8-4.5M12 12v9")],
  gamepad: [p("M6.5 8h11a4.5 4.5 0 0 1 0 9h-11a4.5 4.5 0 0 1 0-9z"), p("M8 11v3M6.5 12.5h3") + c(15.5, 11.5, 0.8) + c(17.3, 13.5, 0.8)],
  image: [p("M4 5h16v14H4z"), p("M4 16l4.5-4 4 3.5 3-2.5 4.5 4") + c(9, 9.5, 1.5)],
  film: [p("M4 5h16v14H4zM8 5v14M16 5v14"), p("M4 9.5h4M4 14.5h4M16 9.5h4M16 14.5h4")],
  // 开发
  terminal: [p("M12.5 17h6.5"), p("M5 8l4 4-4 4")],
  code: [p("M8 7.5L3.5 12 8 16.5M16 7.5l4.5 4.5-4.5 4.5"), p("M13.6 5.5l-3.2 13")],
  braces: [p("M9 4c-2 0-3 1-3 3v2c0 1.5-.8 3-2 3 1.2 0 2 1.5 2 3v2c0 2 1 3 3 3M15 4c2 0 3 1 3 3v2c0 1.5.8 3 2 3-1.2 0-2 1.5-2 3v2c0 2-1 3-3 3"), c(12, 12, 1.1)],
  branch: [c(7, 6, 2.2) + c(7, 18, 2.2) + p("M7 8.2v7.6"), c(17, 8, 2.2) + p("M17 10.2V11a4 4 0 0 1-4 4H7")],
  merge: [c(6, 6, 2.2) + c(6, 18, 2.2) + p("M6 8.2v7.6"), c(18, 18, 2.2) + p("M18 15.8V10a4 4 0 0 0-4-4h-3M13 3.5L10.5 6 13 8.5")],
  hexagon: [p("M12 3l7.8 4.5v9L12 21l-7.8-4.5v-9z"), c(12, 12, 2.8)],
  package: [p("M12 3l7.8 4.5v9L12 21l-7.8-4.5v-9zM4.2 7.5L12 12l7.8-4.5M12 12v9"), p("M8 5.3l7.8 4.5")],
  layers: [p("M4 12l8 4 8-4M4 16l8 4 8-4"), p("M12 4l8 4-8 4-8-4z")],
  container: [p("M3 8h18v10H3z"), p("M7.5 11v4M12 11v4M16.5 11v4")],
  bolt: ["", p("M13 3L5 13.5h6L10 21l8-10.5h-6z")],
  download: [p("M5 20h14"), p("M12 4v11M7.5 11l4.5 4.5 4.5-4.5")],
  upload: [p("M5 20h14"), p("M12 15V4M7.5 8.5L12 4l4.5 4.5")],
  plug: [p("M6.5 8h11v3a5.5 5.5 0 0 1-11 0zM12 16.5V21"), p("M9 3v5M15 3v5")],
  chip: [p("M7 7h10v10H7zM10 3v4M14 3v4M10 17v4M14 17v4M3 10h4M3 14h4M17 10h4M17 14h4"), p("M10.3 10.3h3.4v3.4h-3.4z")],
  grid: [p("M4 4h6.5v6.5H4zM4 13.5h6.5V20H4zM13.5 13.5H20V20h-6.5z"), p("M13.5 4H20v6.5h-6.5z")],
  // 联网、服务
  link: [p("M14 10a4 4 0 0 0-5.7 0l-3 3a4 4 0 0 0 5.7 5.7l1-1"), p("M10 14a4 4 0 0 0 5.7 0l3-3a4 4 0 0 0-5.7-5.7l-1 1")],
  globe: [c(12, 12, 9) + p("M12 3c3 3 3 15 0 18M12 3c-3 3-3 15 0 18"), p("M3 12h18")],
  cloud: ["", p("M7 18.5a4.5 4.5 0 0 1-.6-8.96A6 6 0 0 1 18 10.5a4 4 0 0 1-.5 8z")],
  server: [p("M4 5h16v6H4zM4 13h16v6H4z"), c(7.5, 8, 0.9) + c(7.5, 16, 0.9)],
  database: [p("M4 6.5v11c0 1.7 3.6 3 8 3s8-1.3 8-3v-11M4 12c0 1.7 3.6 3 8 3s8-1.3 8-3"), p("M4 6.5c0-1.7 3.6-3 8-3s8 1.3 8 3-3.6 3-8 3-8-1.3-8-3z")],
  triangle: ["", p("M12 4.5l9 15H3z")],
  chat: [p("M5 5h14a2 2 0 0 1 2 2v8a2 2 0 0 1-2 2h-7l-4.5 3.5V17H5a2 2 0 0 1-2-2V7a2 2 0 0 1 2-2z"), p("M8 9.5h8M8 12.7h5")],
  bell: [p("M6 16v-5a6 6 0 0 1 12 0v5l1.5 2h-15z"), p("M10 20.5a2.2 2.2 0 0 0 4 0")],
  search: [c(11, 11, 6.5), p("M16 16l4.5 4.5")],
  // 其他
  spark: [p("M18.5 3.5v3M17 5h3"), p("M11 6c.7 4.7 2.3 6.3 7 7-4.7.7-6.3 2.3-7 7-.7-4.7-2.3-6.3-7-7 4.7-.7 6.3-2.3 7-7z")],
  shield: [p("M12 3l7.5 3v6c0 4.5-3.2 7.6-7.5 9-4.3-1.4-7.5-4.5-7.5-9V6z"), p("M9 12l2.2 2.2L15 10.5")],
  atom: ['<ellipse cx="12" cy="12" rx="9.5" ry="3.8" transform="rotate(60 12 12)"/><ellipse cx="12" cy="12" rx="9.5" ry="3.8" transform="rotate(-60 12 12)"/>', c(12, 12, 1.5)],
  user: [p("M4.5 20a7.5 7.5 0 0 1 15 0"), c(12, 8.5, 3.8)],
  home: [p("M4 11l8-7 8 7v9H4z"), p("M9.5 20v-6h5v6")],
  music: [p("M10 17.5V6l9.5-2v11.5"), c(7.5, 17.5, 2.5) + c(17, 15.5, 2.5)]
};
var ICON_GLYPH_IDS = Object.keys(ICON_GLYPHS);
var isIconGlyph = (v) => typeof v === "string" && Object.prototype.hasOwnProperty.call(ICON_GLYPHS, v);
var isIconHue = (v) => typeof v === "string" && ICON_HUES.includes(v);
function iconHueFor(seed) {
  let hash = 0;
  for (let i = 0; i < seed.length; i++) hash = hash * 31 + seed.charCodeAt(i) >>> 0;
  return ICON_HUES[hash % ICON_HUES.length];
}
var DRAW_TAGS = /* @__PURE__ */ new Set(["path", "circle", "ellipse", "rect", "line", "polyline", "polygon", "g"]);
var DRAW_ATTRS = /* @__PURE__ */ new Set(["d", "cx", "cy", "r", "rx", "ry", "x", "y", "x1", "y1", "x2", "y2", "width", "height", "points", "transform", "opacity"]);
var MAX_DRAW_CHARS = 2400;
function checkIconDrawing(draw, field = "draw") {
  if (typeof draw !== "string" || !draw.trim()) return `${field} \u8981\u662F\u4E00\u6BB5 SVG \u56FE\u5F62\uFF0C\u6BD4\u5982 '<path d="M5 12h14"/>'`;
  if (draw.length > MAX_DRAW_CHARS) return `${field} \u592A\u957F\u4E86\uFF08${draw.length} \u4E2A\u5B57\u7B26\uFF0C\u6700\u591A ${MAX_DRAW_CHARS}\uFF09\uFF1A\u56FE\u6807\u8981\u7B80\u5355\uFF0C\u4E09\u4E94\u7B14\u5C31\u591F`;
  if (/[^\x20-\x7e\n]/.test(draw) || /<!|<\?|&/.test(draw)) return `${field} \u91CC\u53EA\u80FD\u6709 SVG \u56FE\u5F62\u6807\u7B7E\uFF08\u4E0D\u8981\u6587\u5B57\u3001\u6CE8\u91CA\u3001\u5B9E\u4F53\uFF09`;
  for (const match of Array.from(draw.matchAll(/<\/?\s*([^\s/>]+)/g))) {
    if (!DRAW_TAGS.has(match[1])) return `${field} \u91CC\u4E0D\u80FD\u7528 <${match[1]}>\uFF1A\u53EA\u6536 ${Array.from(DRAW_TAGS).join(" / ")}`;
  }
  for (const match of Array.from(draw.matchAll(/\s([^\s=<>/"']+)\s*=/g))) {
    if (!DRAW_ATTRS.has(match[1])) return `${field} \u91CC\u4E0D\u8981\u5199 ${match[1]}\uFF1A\u989C\u8272\u3001\u7EBF\u5BBD\u3001\u7EBF\u578B\u662F\u7EDF\u4E00\u7ED9\u7684\uFF0C\u56FE\u5F62\u53EA\u5199\u51E0\u4F55\uFF08${Array.from(DRAW_ATTRS).slice(0, 8).join("\u3001")}\u2026\uFF09`;
  }
  const TAG = /<(\/?)([a-z]+)((?:\s+[a-zA-Z0-9]+="[^"<>]*")*)\s*(\/?)>/g;
  if (draw.replace(TAG, "").trim()) return `${field} \u91CC\u6709\u6CA1\u5199\u5B8C\u6574\u7684\u6807\u7B7E\uFF08\u6216\u5939\u4E86\u6587\u5B57\uFF09\uFF1A\u6BCF\u4E2A\u6807\u7B7E\u5199\u6210 <path d="\u2026"/> \u8FD9\u6837\uFF0C\u5C5E\u6027\u503C\u7528\u53CC\u5F15\u53F7\u3001\u7ED3\u5C3E\u5E26 />`;
  const open = [];
  for (const [, closing, name, attrs, selfClosed] of Array.from(draw.matchAll(TAG))) {
    if (!closing) {
      if (!selfClosed) open.push(name);
      continue;
    }
    if (attrs || selfClosed || open.pop() !== name) return `${field} \u91CC\u7684 </${name}> \u5BF9\u4E0D\u4E0A\u524D\u9762\u7684\u5F00\u5934`;
  }
  if (open.length) return `${field} \u91CC\u7684 <${open[open.length - 1]}> \u6CA1\u6709\u6536\u5C3E\uFF1A\u5199\u6210 <${open[open.length - 1]} \u2026/>`;
  return null;
}
var escapeText = (text) => text.replace(/[&<>"']/g, (ch) => `&#${ch.charCodeAt(0)};`);
function iconMarkSvg(spec) {
  if (!isIconHue(spec.hue)) throw new Error(`\u56FE\u6807\u7684 hue\u300C${String(spec.hue)}\u300D\u4E0D\u8BA4\u8BC6\uFF1A\u4ECE ${ICON_HUES.join(" / ")} \u91CC\u6311`);
  let front;
  if (spec.draw !== void 0 || spec.accent !== void 0) {
    for (const field of ["draw", "accent"]) {
      const problem = spec[field] === void 0 ? null : checkIconDrawing(spec[field], field);
      if (problem) throw new Error(problem);
    }
    front = `<g class="b">${spec.draw ?? ""}</g><g class="a">${spec.accent ?? ""}</g>`;
  } else if (spec.glyph !== void 0 || spec.letter === void 0) {
    if (!isIconGlyph(spec.glyph)) throw new Error(`\u56FE\u6807\u7684 glyph\u300C${String(spec.glyph)}\u300D\u4E0D\u8BA4\u8BC6\uFF1A\u4ECE\u8FD9\u4E9B\u91CC\u6311\uFF08\u6216\u8005\u7528 draw / accent \u81EA\u5DF1\u753B\uFF09\u2014\u2014${ICON_GLYPH_IDS.join(" ")}`);
    const [base, accent] = ICON_GLYPHS[spec.glyph];
    front = `<g class="b">${base}</g><g class="a">${accent}</g>`;
  } else {
    front = "";
  }
  const layer = front ? `<g fill="none" stroke-width="${STROKE_WIDTH}" stroke-linecap="round" stroke-linejoin="round">${front}</g>` : `<text class="l" x="12" y="12.4" text-anchor="middle" dominant-baseline="central" font-family="-apple-system,BlinkMacSystemFont,'PingFang SC','Segoe UI','Microsoft YaHei',sans-serif" font-size="17" font-weight="600">${escapeText(Array.from((spec.letter ?? "").trim())[0]?.toUpperCase() || "\xB7")}</text>`;
  const light = ICON_HUE_HEX[spec.hue];
  const dark = ICON_HUE_HEX_DARK[spec.hue];
  return `<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 ${ICON_VIEW} ${ICON_VIEW}" data-op-icon="1"><style>.b{stroke:#2B2B27}.a{stroke:${light}}.l{fill:${light}}@media (prefers-color-scheme:dark){.b{stroke:#E6EAED}.a{stroke:${dark}}.l{fill:${dark}}}</style>${layer}</svg>`;
}
function iconMarkDataUri(spec) {
  return `data:image/svg+xml;charset=utf-8,${encodeURIComponent(iconMarkSvg(spec))}`;
}
function appIcon(spec) {
  const svg = iconMarkSvg({ hue: spec.hue, glyph: spec.glyph, draw: spec.draw, accent: spec.accent });
  return [{ src: `data:image/svg+xml;base64,${btoa(svg)}`, mimeType: "image/svg+xml", sizes: ["any"] }];
}
export {
  ICON_GLYPHS,
  ICON_GLYPH_IDS,
  ICON_HUES,
  ICON_HUE_HEX,
  ICON_HUE_HEX_DARK,
  ICON_VIEW,
  appIcon,
  checkIconDrawing,
  iconHueFor,
  iconMarkDataUri,
  iconMarkSvg,
  isIconGlyph,
  isIconHue
};
