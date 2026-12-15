#!/usr/bin/env node
// Composes marketplace listing images from real screenshots.
// Usage: node tools/marketplace-images.mjs <shotsDir> [outDir]
// Keep screenshots outside the repo. Screenshot sizes and crops come from <shotsDir>/crop.json.
import { execFileSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, writeFileSync, existsSync, readFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve, dirname } from 'node:path';
import { pathToFileURL, fileURLToPath } from 'node:url';

const here = dirname(fileURLToPath(import.meta.url));
if (!process.argv[2]) {
  console.error('usage: node tools/marketplace-images.mjs <shots-dir> [out-dir]  (screenshots stay outside the repo)');
  process.exit(1);
}
const shotsDir = resolve(process.argv[2]);
const outDir = resolve(process.argv[3] ?? join(here, '..', 'docs', 'marketplace', 'assets'));
const CHROME = process.env.CHROME_BIN || '/Applications/Google Chrome.app/Contents/MacOS/Google Chrome';

// crop.json sets the default {src: {w, h}, crop: {x, y, w, h}}.
// Optional per[filename] entries supply the same pair for individual screenshots.
const cropFile = join(shotsDir, 'crop.json');
const crops = existsSync(cropFile) ? JSON.parse(readFileSync(cropFile, 'utf8')) : {
  src: { w: 1398, h: 675 },
  crop: { x: 664, y: 112, w: 734, h: 563 },
};

const workbench = 's2-workbench.jpg';
const coverShot = 's0-cover.jpg';
const details = [
  ['detail-1-today.png', 's1-today.jpg', '今日：先做最重要的一件事', '今日焦点、今天的时间块和到期复盘，打开就能看到'],
  ['detail-2-schedule.png', workbench, '拖拽排期，重复安排一次排好', '把目标拖进日历或点「安排…」；每周例会设一次，改一次、改之后或改全部都行'],
  ['detail-3-priority.png', 's3-quadrant.jpg', '轻重缓急：四象限一眼分清', '按重要、紧急放进四个格子，直接调整优先级'],
  ['detail-4-projects.png', 's4-projects.jpg', '要事为先：项目自动评分排序', '截止压力、复盘压力和相关人热度都算进分数，可置顶并写明理由'],
  ['detail-5-review.png', 's5-review.jpg', '复盘：到期提醒，一键记录', '逾期的项目排在最前；记录结论后，下次复盘日期自动更新'],
];

const FONT = `-apple-system,BlinkMacSystemFont,'PingFang SC','Helvetica Neue',sans-serif`;
const esc = (s) => s.replace(/&/g, '&amp;').replace(/</g, '&lt;');
// Keep clauses together when they fit, wrapping longer ones inside the text column.
const clauses = (s) => esc(s).split(/(?<=[，、：；])/).map((c) => `<span style="display:inline-block;max-width:100%;text-wrap:balance">${c}</span>`).join('');

function fitShot(file, maxW, maxH) {
  const { src, crop } = crops.per?.[file] ?? crops;
  const s = Math.min(1, maxW / crop.w, maxH / crop.h);
  return { file, src, crop, s, w: Math.round(crop.w * s), h: Math.round(crop.h * s) };
}

// Cropped screenshot at scale s (1 = native), via CSS background-position.
function shot({ file, src, crop, s, w, h }, left, top) {
  const url = pathToFileURL(join(shotsDir, file)).href;
  return `<div style="position:absolute;left:${left}px;top:${top}px;box-sizing:content-box;
    width:${w}px;height:${h}px;border:1px solid #dfe3ea;background:#fff;
    box-shadow:0 12px 36px rgba(31,45,90,.14),0 2px 6px rgba(31,45,90,.08);overflow:hidden">
    <div style="width:100%;height:100%;background:url('${url}') no-repeat;
      background-size:${src.w * s}px ${src.h * s}px;
      background-position:${-crop.x * s}px ${-crop.y * s}px"></div></div>`;
}

const page = (w, h, body) => `<!doctype html><html><head><meta charset="utf-8"><style>
html,body{margin:0;padding:0;width:${w}px;height:${h}px;overflow:hidden}
body{position:relative;background:#f3f6fd;font-family:${FONT};color:#1f2329}
.t{position:absolute;font-weight:700;letter-spacing:-.01em;word-break:keep-all;overflow-wrap:anywhere}
.s{position:absolute;color:#646a73;line-height:1.55}
.col{position:absolute;display:flex;flex-direction:column;justify-content:center}
</style></head><body>${body}</body></html>`;

function detail(shotFile, title, sub) {
  const image = fitShot(shotFile, 740, 600);
  const W = 1160, H = 640, sx = W - 24 - image.w - 2, sy = Math.round((H - image.h - 2) / 2);
  const colX = 48, colW = sx - colX - 28;
  return page(W, H, `
    <div class="col" style="left:${colX}px;width:${colW}px;top:${sy}px;height:${image.h + 2}px">
      <div class="t" style="position:static;font-size:40px;line-height:1.28">${clauses(title)}</div>
      <div class="s" style="position:static;margin-top:20px;font-size:18px">${clauses(sub)}</div>
    </div>
    ${shot(image, sx, sy)}`);
}

function cover() {
  const image = fitShot(coverShot, 0.62 * 734, 0.62 * 563);
  const W = 700, H = 436, sx = W - 20 - image.w - 2, sy = Math.round((H - image.h - 2) / 2);
  const colX = 28, colW = sx - colX - 16;
  return page(W, H, `
    <div class="t" style="left:${colX}px;width:${colW}px;top:96px;font-size:30px;line-height:1.25">Osborn PA<br>工作台</div>
    <div class="s" style="left:${colX}px;width:${colW}px;top:190px;font-size:15px">${clauses("目标、要事和日历放进一个边栏")}</div>
    ${shot(image, sx, sy)}`);
}

mkdirSync(outDir, { recursive: true });
const tmp = mkdtempSync(join(tmpdir(), 'mkt-img-'));
const jobs = [
  ...details.map(([out, src, t, s]) => ({ out, w: 1160, h: 640, src, html: detail(src, t, s) })),
  { out: 'cover-700x436.png', w: 700, h: 436, src: coverShot, html: cover() },
];
for (const j of jobs) {
  if (!existsSync(join(shotsDir, j.src))) throw new Error(`missing screenshot: ${join(shotsDir, j.src)}`);
  const htmlPath = join(tmp, j.out.replace(/\.png$/, '.html'));
  writeFileSync(htmlPath, j.html);
  execFileSync(CHROME, ['--headless=new', '--disable-gpu', '--hide-scrollbars', '--force-device-scale-factor=1',
    `--window-size=${j.w},${j.h}`, `--screenshot=${join(outDir, j.out)}`, pathToFileURL(htmlPath).href],
    { stdio: 'ignore' });
  console.log('wrote', join(outDir, j.out));
}
