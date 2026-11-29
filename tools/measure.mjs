#!/usr/bin/env node
// ============================================================================
// GIGA Standard v5 §7 — 実測ツール（Chrome拡張 D型用）
//
// 「読むだけでは分からない」ものを実ブラウザで測る。測るのは4つ。
//   1. コントラスト比（§2-8）
//   2. タップ領域 44px（§2-9。疑似要素の当たり判定を含める）
//   3. CSP違反と JS エラー（§2-13）
//   4. 横スクロール（320px 幅）
//
// 【なぜ拡張機能をそのままブラウザに読ませないのか】
// popup.html は chrome.* API に依存するため、ただ開くと最初の1行で落ちて
// 何も描画されず「0件でした」という無意味な数字が出る。
// そこで chrome.* のダミーを差し込み、実際にアプリが動いた状態を測る。
//
// 【なぜ CSP をヘッダーで付けるのか】
// MV3 の拡張機能ページには既定で script-src 'self'; object-src 'self' が
// 効いている。これを再現しないと、インラインの onerror= が「動くもの」として
// 測られてしまい、本番と違う結果になる（実際にこれで1件見つかった）。
//
// 使い方:
//   node tools/measure.mjs            … 学校のフィルタリングを再現して測る（既定）
//   node tools/measure.mjs --online   … 外部への取得を許して測る
//   node tools/measure.mjs --selftest … 検査自身が壊れていないことを確かめる
//
// 【ページの中で測るところは、艦隊で共通の scanPage を使う】
// コントラスト・タップ領域・横へのはみ出しは
// .claude/skills/giga-measure/scripts/inpage.mjs の scanPage で測る（正本の写し。
// ここからは直さない。直すなら GIGAyama.github.io/standards/ の側）。
// 以前ここに手書きしていた測り方は、キャンバスから読んだ色をもう一度アルファで割っていた。
// getImageData の値はもう割ってあるので 2 度割りになり、半透明の地を実際より明るく読んで
// コントラストを高く言いすぎていた（3.19 が 4.45 に化ける形）。
// scanPage は基準に届かないものだけを返すので、通っているものを比の低い順に並べる
// --all は無くした。
//
// 【--selftest がなぜ要るか】
// 「0件でした」だけでは、基準を満たしているのか、検査が何も見ていないのかを
// 区別できない。わざと読めない色を差し込み、それが捕まることを確かめる。
// ============================================================================

import http from 'node:http';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { chromium } from 'playwright';
import { scanPage } from '../.claude/skills/giga-measure/scripts/inpage.mjs';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const OFFLINE = !process.argv.includes('--online');
const SELFTEST = process.argv.includes('--selftest');
// タップ領域の下限（§2-9）。このリポジトリはずっと 44px で測ってきた
const TAP_MIN_PX = 44;

// 学校のフィルタリングで塞がれうる宛先。ここを塞いだ状態が「教室の既定値」である。
const BLOCKED = [
  'fonts.googleapis.com', 'fonts.gstatic.com',
  'ssl.gstatic.com', 'www.google.com', 'lh3.googleusercontent.com',
];

const MIME = { '.html': 'text/html; charset=utf-8', '.css': 'text/css; charset=utf-8',
  '.js': 'text/javascript; charset=utf-8', '.json': 'application/json', '.png': 'image/png',
  '.svg': 'image/svg+xml', '.webmanifest': 'application/manifest+json' };

function serve() {
  const server = http.createServer((req, res) => {
    const rel = decodeURIComponent(req.url.split('?')[0]).replace(/^\/+/, '') || 'popup.html';
    const file = path.join(ROOT, rel);
    if (!file.startsWith(ROOT) || !fs.existsSync(file) || fs.statSync(file).isDirectory()) {
      res.writeHead(404); return res.end('not found');
    }
    const ext = path.extname(file);
    const headers = { 'Content-Type': MIME[ext] || 'application/octet-stream' };
    // MV3 拡張機能ページの既定 CSP を再現する（これが無いと測る意味が変わる）
    if (ext === '.html') headers['Content-Security-Policy'] = "script-src 'self'; object-src 'self';";
    res.writeHead(200, headers);
    res.end(fs.readFileSync(file));
  });
  return new Promise(r => server.listen(0, '127.0.0.1', () => r(server)));
}

// --- ブラウザの中で測る（共通の scanPage）-----------------------------------
// 返ってきたものを、この道具の報告の形（sel / w / h …）に直して渡す。
const measure = async (page) => {
  const r = await page.evaluate(scanPage, { tapMinPx: TAP_MIN_PX });
  return {
    contrast: r.contrast.map((c) => ({ sel: c.selector, text: c.text, color: c.color, bg: c.background,
      size: c.fontSizePx, bold: c.bold, ratio: c.ratio, need: c.required })),
    taps: r.taps.map((t) => ({ sel: t.selector, label: t.label, w: t.width, h: t.height })),
    // 「0件でした」が「何も見ていない」ではないことを見分けるための、測った数
    checked: r.checked,
    overflow: r.overflow,
  };
};

// ホバー・フォーカス時の色は、放っておくと一度も測られない。
// ところが「ボタンに乗せたときだけ白抜きになる」という形は多く、
// そこが基準未満でも普通の走査では見つからない。
// :hover / :focus のルールを .__probe というクラスに複製して、
// 実際に当てた状態で測れるようにする。
const HOVER_PROBE = /* js */ `(() => {
  const out = [];
  for (const sheet of document.styleSheets) {
    let rules; try { rules = sheet.cssRules; } catch { continue; }
    for (const rule of rules) {
      if (!rule.selectorText || !/:hover|:focus(-visible)?/.test(rule.selectorText)) continue;
      const cloned = rule.selectorText
        .split(',')
        .map(s => s.trim().replace(/:hover|:focus-visible|:focus/g, '.__probe'))
        .join(',');
      out.push(cloned + '{' + rule.style.cssText + '}');
    }
  }
  const st = document.createElement('style');
  st.id = '__probe-styles';
  st.textContent = out.join('\\n');
  document.head.appendChild(st);
  // 実際に当たっている要素にだけ付ける
  let n = 0;
  for (const el of document.querySelectorAll('a,button,input,[role=button]')) { el.classList.add('__probe'); n++; }
  return n;
})()`;

// --- chrome.* のダミー ------------------------------------------------------
// 戻り値の見本を与えて本編まで進める（§7-3 と同じ考え方）。
const CHROME_STUB = /* js */ `
window.__gigaStore = { sync: {}, local: {} };
const area = (name) => ({
  get: async (keys) => {
    const s = window.__gigaStore[name];
    if (typeof keys === 'string') return { [keys]: s[keys] };
    if (Array.isArray(keys)) return Object.fromEntries(keys.map(k => [k, s[k]]).filter(e => e[1] !== undefined));
    return { ...s };
  },
  set: async (obj) => { Object.assign(window.__gigaStore[name], obj); },
  remove: async () => {}, clear: async () => {},
});
window.chrome = {
  runtime: { getURL: (p) => location.origin + '/' + p, id: 'measure', lastError: null },
  storage: { sync: area('sync'), local: area('local') },
  tabs: {
    query: async () => ([{ id: 1, windowId: 1, url: 'https://example.com/', title: 'テストページ - Example', favIconUrl: '' }]),
    update: async () => ({}), create: async () => ({}),
  },
  windows: { update: async () => ({}) },
  i18n: { getMessage: () => '' },
};
`;

const run = async () => {
  const server = await serve();
  const base = `http://127.0.0.1:${server.address().port}`;
  const browser = await chromium.launch();
  const results = {};

  for (const scheme of ['light', 'dark']) {
    const ctx = await browser.newContext({ colorScheme: scheme, viewport: { width: 400, height: 900 } });
    await ctx.addInitScript(CHROME_STUB);
    if (OFFLINE) {
      await ctx.route('**/*', (route) => {
        const h = new URL(route.request().url()).hostname;
        return BLOCKED.includes(h) ? route.abort('blockedbyclient') : route.continue();
      });
    }
    const page = await ctx.newPage();
    const errors = [], csp = [], blocked = [];
    page.on('console', (m) => {
      const t = m.text();
      if (/Content Security Policy|Refused to/i.test(t)) csp.push(t);
      // 外部資産が塞がれること自体は「学校での既定の状態」であって不具合ではない。
      // 大事なのは、塞がれたあとに代わりの絵が出ているか（icons の数字を見る）。
      // ここを JS エラーと一緒に数えると、狙って再現した状態で常に赤くなる。
      else if (m.type() === 'error' && /net::ERR_|Failed to load resource/i.test(t)) blocked.push(t);
      else if (m.type() === 'error') errors.push(t);
    });
    page.on('pageerror', (e) => errors.push(String(e)));

    await page.goto(`${base}/popup.html`, { waitUntil: 'networkidle' });
    await page.waitForTimeout(400);

    // 検査自身が動いていることの確認。読めない色をわざと差し込み、捕まるか見る。
    if (SELFTEST) {
      await page.evaluate(() => {
        const st = document.createElement('style');
        st.textContent = '#__canary{color:#f2f2f2;background:#fff;font-size:12px}';
        document.head.appendChild(st);
        const p = document.createElement('p');
        p.id = '__canary'; p.textContent = 'わざと読めなくした文字';
        document.body.appendChild(p);
        const b = document.createElement('button');
        b.id = '__canary-tap'; b.textContent = '小';
        b.style.cssText = 'width:12px;height:12px;padding:0;border:0';
        document.body.appendChild(b);
      });
    }

    const views = { launcher: '#launcher-view', addForm: '#add-form-view', settings: '#settings-view' };
    const per = {};
    for (const [name, id] of Object.entries(views)) {
      await page.evaluate((sel) => {
        for (const v of ['#launcher-view', '#add-form-view', '#settings-view']) {
          document.querySelector(v).classList.toggle('hidden', v !== sel);
        }
        // ホバーでしか出ない操作ボタンも測る（見えないから測らない、では見落とす）
        document.querySelectorAll('.item-actions').forEach(e => (e.style.display = 'flex'));
      }, id);
      per[name] = await measure(page);
    }

    // トーストは既定で hidden なので、そのままでは一度も測られない。
    // 「保存しました」「エラー」は児童がいちばん見る文字なので必ず測る。
    for (const kind of ['success', 'error']) {
      await page.evaluate((k) => {
        const t = document.getElementById('toast');
        t.className = 'toast ' + k;
        t.textContent = k === 'error' ? '正しい設定ファイルではありません' : '保存しました';
      }, kind);
      per['toast:' + kind] = await measure(page);
    }

    // ホバー／フォーカス状態を当てて測り直す
    await page.evaluate(() => {
      for (const v of ['#launcher-view', '#add-form-view', '#settings-view']) {
        document.querySelector(v).classList.remove('hidden');
      }
      document.querySelectorAll('.item-actions').forEach(e => (e.style.display = 'flex'));
    });
    await page.evaluate(HOVER_PROBE);
    per['hover/focus'] = await measure(page);

    // 320px 幅で横スクロールが出ないか（この幅で見るのは、はみ出しだけ。
    // 文字とタップ領域は上の各画面で測ってある）
    await page.setViewportSize({ width: 320, height: 640 });
    await page.waitForTimeout(150);
    const narrow = (await measure(page)).overflow;

    // 既定アイコンが実際に絵として出ているか（フィルタリング下での見え方）
    const icons = await page.evaluate(() => {
      const imgs = [...document.querySelectorAll('.app-icon')];
      return { total: imgs.length, broken: imgs.filter(i => !i.complete || i.naturalWidth === 0).length };
    });

    results[scheme] = { per, narrow, icons, errors, csp, blocked };
    await ctx.close();
  }

  await browser.close();
  server.close();

  // --- 報告 ---
  let ng = 0;
  for (const [scheme, r] of Object.entries(results)) {
    console.log(`\n===== ${scheme} =====`);
    for (const [view, d] of Object.entries(r.per)) {
      console.log(`  [${view}] コントラスト未満 ${d.contrast.length}件 / タップ44px未満 ${d.taps.length}件`
        + `（測った数: 文字 ${d.checked.texts}・押せるもの ${d.checked.taps}）`);
      for (const c of d.contrast) console.log(`    ✗ ${c.ratio} (要 ${c.need}) ${c.sel} "${c.text}" ${c.color} on ${c.bg} ${c.size}px${c.bold ? '/太字' : ''}`);
      for (const t of d.taps) console.log(`    ✗ ${t.w}×${t.h} ${t.sel} "${t.label}"`);
      ng += d.contrast.length + d.taps.length;
    }
    const wide = r.narrow.scrollWidth > r.narrow.clientWidth;
    console.log(`  320px 横スクロール: ${wide ? 'あり ✗ (' + r.narrow.scrollWidth + '>' + r.narrow.clientWidth + ')' : 'なし ✓'}`);
    for (const o of r.narrow.offenders) console.log(`    ✗ 右端 ${o.right}px ${o.selector}`);
    if (wide) ng++;
    console.log(`  アイコン: ${r.icons.broken}/${r.icons.total} 枚が表示できていない${OFFLINE ? '（フィルタリング再現時）' : ''}`);
    if (r.icons.broken) ng++;
    console.log(`  CSP違反: ${r.csp.length}件 / JSエラー: ${r.errors.length}件`);
    console.log(`  外部資産の取得失敗: ${r.blocked.length}件${OFFLINE ? '（塞いで測っているので想定どおり）' : ' ← --online なのに落ちている'}`);
    for (const c of r.csp) console.log(`    ! ${c.slice(0, 160)}`);
    for (const e of r.errors) console.log(`    ! ${e.slice(0, 160)}`);
    ng += r.csp.length + r.errors.length;
    // 外へ出られる状態で落ちているなら、それは本当の不具合
    if (!OFFLINE) ng += r.blocked.length;
  }
  console.log(`\n合計 NG: ${ng}件`);
  process.exit(ng ? 1 : 0);
};

run().catch((e) => { console.error(e); process.exit(2); });
