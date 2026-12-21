#!/usr/bin/env node
// サイト自身のアイコン一式（タブのファビコン・apple-touch-icon・PWA アイコン）を書き出す。生成物は commit する（#151）。
// 意匠: Anton の M を三毛猫のパッチ（橙・クリーム・茶）で塗り、濃色の輪郭を付ける（ステッカー風）。
// 外側のクリーム色の縁（rim）は付けない（ファビコンは #216 で先行、全アイコンは #422 で統一）。残すのは濃色の輪郭（line）だけ。
// M は文字でなく path（ロゴと同じ自己ホスト Anton サブセットのグリフ輪郭。フォント非依存）。
// 字形はロゴに合わせ横長（#395）: ロゴの M は logo-layout で scaleX(1.5) の横伸ばし（style.css / index.html の __miseLogo）。
// アイコンもグリフを横 1.5 倍にし、縦横比が変わるぶん各デザインの高さを詰め直して 512 キャンバスと maskable 安全領域に収める。
// 背景は通常版（favicon / icon-192 / icon-512）は透過（地の rect を置かない）。濃色地は apple-touch-icon と maskable だけ（#395）。
// 出力: public/favicon.svg（小サイズ版）/ public/favicon.ico（16・32 は小サイズ版、48 は通常サイズ、いずれも外縁なし）/
//       public/pwa/icon-180.png（濃色地。iOS は透過を黒で塗るため）/ icon-192.png / icon-512.png（透過）/ icon-maskable-512.png（濃色地）
// 実行: node scripts/build-pwa-icons.mjs（playwright と Chromium が必要。package.json の依存には入れていない。
//   別の場所にある場合は PLAYWRIGHT_MODULE=<playwright のエントリのパス（CJS・ESM どちらも可）> CHROMIUM_PATH=<chrome 実行ファイル> で指す）
import fs from 'node:fs';
import { fileURLToPath, pathToFileURL } from 'node:url';

const root = fileURLToPath(new URL('../', import.meta.url));
const M = 'M78 0V1760H614L762 687L909 1760H1450V0H1128V1268L926 0H610L396 1268V0Z'; // グリフ座標（高さ 1760、中心 x=764）
const GH = 1760;
const DARK = '#202831';
// 帯の位置（30/31/57/58/72/73%）と向きはロゴの linear-gradient(135deg) と同じ（左上→右下。#395）。
// パスには Y 反転（scale(s,-s)）が掛かるため、グリフ座標では y を逆向き（y1=1 → y2=0）に置くと画面では左上→右下になる。
// 旧い x1=0,y1=0 → x2=1,y2=1 は反転で左下→右上になり、ロゴと斜め線が左右逆だった。
const GRAD = '<linearGradient id="g" x1="0" y1="1" x2="1" y2="0"><stop offset="0" stop-color="#ee8a3c"/><stop offset=".30" stop-color="#ee8a3c"/><stop offset=".31" stop-color="#fff1d6"/><stop offset=".57" stop-color="#fff1d6"/><stop offset=".58" stop-color="#8a5a37"/><stop offset=".72" stop-color="#8a5a37"/><stop offset=".73" stop-color="#ee8a3c"/><stop offset="1" stop-color="#ee8a3c"/></linearGradient>';

// h: 512 キャンバス上での M の高さ。line: 輪郭の太さ（512 キャンバス上の px。パスを中心に両側へ半分ずつ広がる）
// WIDE: ロゴの M と同じ横伸ばし倍率（#395）。横の輪郭はロゴの scaleX と同様に横方向へ WIDE 倍の太さで描かれる。
const WIDE = 1.5;
function icon({ h, line, bg = null, rx = 0 }) {
  const s = h / GH, sx = s * WIDE, tx = 256 - sx * 764, ty = 256 + h / 2;
  const t = `transform="translate(${tx.toFixed(2)} ${ty.toFixed(2)}) scale(${sx.toFixed(5)} ${(-s).toFixed(5)})"`;
  const w = px => (px / s).toFixed(1);
  const p = extra => `<path d="${M}" ${t} ${extra}/>`;
  return `<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 512 512"><defs>${GRAD}</defs>`
    + (bg ? `<rect width="512" height="512" ${rx ? `rx="${rx}" ` : ''}fill="${bg}"/>` : '')
    + p(`fill="${DARK}" stroke="${DARK}" stroke-width="${w(line)}" stroke-linejoin="round"`)
    + p('fill="url(#g)"') + '</svg>\n';
}
// 通常版（180/192/512）と、16/32px 用の小サイズ版（濃色の輪郭を太く・M を大きく）
// 高さは横伸ばし（WIDE）後に 512 キャンバスへ収まるよう決めた（#395）。生成物の alpha 実測では通常版が幅 444・高さ 372、小サイズ版が幅 498・高さ 416（いずれも輪郭込み。#422 で縁なし）。
const NORMAL = { h: 350, line: 22 };
// 輪郭 line=32（512 基準）は 16px で濃色が約 0.5px、32px で約 1px。白いタブでクリーム色の塗りが溶けても M の外形が読める（#151 レビュー）
// 外側のクリーム縁は全アイコンに付けない（ファビコンは #216、全アイコンは #422）。
const SMALL = { h: 384, line: 32 };
const designs = {
  small: icon(SMALL),
  large: icon(NORMAL),
  apple: icon({ h: 350, line: 19, bg: DARK }),
  // maskable は横伸ばしで脚の隅が安全領域（半径 204.8）に触れるため高さを抑える。クリーム縁が無くなったぶん #422 で 230 → 250 に拡大（実測は下の安全領域チェックが担保）
  maskable: icon({ h: 250, line: 15, bg: DARK }),
  maskableContent: icon({ h: 250, line: 15 }), // 安全領域の実測用（背景なし）。check-pwa の alpha 実測用に fixture としても書き出す
};

const PW = process.env.PLAYWRIGHT_MODULE;
const mod = PW ? await import(pathToFileURL(PW).href) : await import('playwright');
const { chromium } = mod.default ?? mod;
const browser = await chromium.launch(process.env.CHROMIUM_PATH ? { executablePath: process.env.CHROMIUM_PATH, args: ['--no-sandbox', '--disable-gpu'] } : {});
const page = await browser.newPage({ viewport: { width: 512, height: 512 }, deviceScaleFactor: 1 });
const outputs = {};
let maskableContentPng = null;
try {
async function render(svg, size) {
  const uri = 'data:image/svg+xml;base64,' + Buffer.from(svg).toString('base64');
  await page.setContent(`<body style="margin:0;background:transparent"><img src="${uri}" width="${size}" height="${size}" style="display:block"></body>`);
  await page.waitForFunction(() => document.images[0].complete);
  return page.screenshot({ clip: { x: 0, y: 0, width: size, height: size }, omitBackground: true });
}
// Chromium が要る処理を全部終えてからまとめて書く（途中で失敗しても半端な生成物を残さない）
Object.assign(outputs, {
  'pwa/icon-180.png': await render(designs.apple, 180),
  'pwa/icon-192.png': await render(designs.large, 192),
  'pwa/icon-512.png': await render(designs.large, 512),
  'pwa/icon-maskable-512.png': await render(designs.maskable, 512),
});

// 安全領域: maskable は中央の半径 40%（512 なら 204.8px）の円に M と輪郭が収まること（背景なしで描いて実測）
await page.setContent(`<body style="margin:0"><img id="i" src="data:image/svg+xml;base64,${Buffer.from(designs.maskableContent).toString('base64')}" width="512" height="512"></body>`);
await page.waitForFunction(() => document.images[0].complete);
const maxR = await page.evaluate(() => {
  const c = document.createElement('canvas'); c.width = c.height = 512;
  const x = c.getContext('2d'); x.drawImage(document.getElementById('i'), 0, 0);
  const d = x.getImageData(0, 0, 512, 512).data; let m = 0;
  for (let y = 0; y < 512; y++) for (let xx = 0; xx < 512; xx++) if (d[(y * 512 + xx) * 4 + 3] > 8) m = Math.max(m, Math.hypot(xx + .5 - 256, y + .5 - 256));
  return m;
});
console.log(`maskable 安全領域: 最大半径 ${maxR.toFixed(1)} / 上限 204.8`);
if (maxR > 204.8) throw new Error('maskable の内容が安全領域を超えている');
// 背景なし描画を fixture として残す: 配送物 icon-maskable-512.png は輪郭 line が地色と同色で、
// check-pwa が地色差分で測ると line を捉えられず過小評価になる。fixture の alpha から真の外接半径を測る。
maskableContentPng = await render(designs.maskableContent, 512);

// ICO: PNG 埋め込み形式（Vista 以降・全モダンブラウザで可）。16/32 は小サイズ版、48 は通常版
const frames = [[16, await render(designs.small, 16)], [32, await render(designs.small, 32)], [48, await render(designs.large, 48)]];
const head = Buffer.alloc(6); head.writeUInt16LE(1, 2); head.writeUInt16LE(frames.length, 4);
let offset = 6 + 16 * frames.length;
const dir = frames.map(([size, png]) => {
  const e = Buffer.alloc(16); e[0] = size; e[1] = size; e.writeUInt16LE(1, 4); e.writeUInt16LE(32, 6); e.writeUInt32LE(png.length, 8); e.writeUInt32LE(offset, 12);
  offset += png.length; return e;
});
outputs['favicon.ico'] = Buffer.concat([head, ...dir, ...frames.map(f => f[1])]);
} finally {
  await browser.close();
}
outputs['favicon.svg'] = designs.small;
for (const [name, data] of Object.entries(outputs)) fs.writeFileSync(root + 'public/' + name, data);
fs.writeFileSync(root + 'tests/fixtures/icon-maskable-content-512.png', maskableContentPng);
console.log('wrote favicon.svg favicon.ico pwa/icon-*.png tests/fixtures/icon-maskable-content-512.png');
