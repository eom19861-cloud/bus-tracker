import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { dirname, join } from 'node:path';

const ROOT = join(dirname(fileURLToPath(import.meta.url)), '..');
const PAGES = ['map2d.html', 'index.html'].map((name) => ({
  name,
  html: readFileSync(join(ROOT, name), 'utf8'),
}));

function inlineScripts(html) {
  return [...html.matchAll(/<script(?![^>]*\bsrc=)[^>]*>([\s\S]*?)<\/script>/g)].map((m) => m[1]);
}

function loadPredictHelpers(html) {
  const needed = ['PRED_DEFAULT_SPEED', 'PRED_MIN_SPEED', 'PRED_MAX_SPEED', 'PRED_MAX_AHEAD', 'PRED_STOP_FRACTION'];
  const consts = needed.map((name) => {
    const m = html.match(new RegExp(`const ${name} = ([0-9.]+);`));
    assert.ok(m, `missing constant ${name}`);
    return `const ${name} = ${Number(m[1])};`;
  }).join('\n');
  const m = html.match(/function clamp\([\s\S]*?(?=\n\s*function (?:cancelRouteAnims|hexToRgb)\()/);
  assert.ok(m, 'predict helper block not found');
  return new Function(`${consts}\n${m[0]}\nreturn { clamp, computePredictCap, estimateSpeed };`)();
}

const METRICS = { total: 100000 };
const ANCHORS = {
  keys: ['34', '35', '36', '37'],
  along: { 34: 800, 35: 1100, 36: 1400, 37: 2000 },
};

for (const { name, html } of PAGES) {
  test(`${name}: refreshes every 15 seconds`, () => {
    assert.match(html, /const REFRESH_MS = 15000;/);
    assert.doesNotMatch(html, /const REFRESH_MS = 30000;/);
  });

  test(`${name}: skips polling while hidden and catches up on visibility`, () => {
    assert.match(html, /if \(document\.hidden\) return;/);
    assert.match(html, /document\.addEventListener\('visibilitychange'/);
  });

  test(`${name}: shows the subtle estimated-movement hint`, () => {
    assert.match(html, /id="liveHint"[^>]*>15초 갱신 · 추정 이동</);
  });

  test(`${name}: inline scripts parse`, () => {
    const scripts = inlineScripts(html);
    assert.ok(scripts.length >= 2);
    for (const script of scripts) {
      assert.doesNotThrow(() => new Function(script));
    }
  });

  test(`${name}: prediction cap stops at the next station 92% point`, () => {
    const { computePredictCap } = loadPredictHelpers(html);
    // 35 → 36 구간 300m → 다음 정류장 직전 92%(276m)에서 멈춤
    assert.ok(Math.abs(computePredictCap(METRICS, ANCHORS, 1100, 35) - (1100 + 300 * 0.92)) < 1e-6);
    // 현재 정류장 꼭짓점이 투영 위치보다 조금 앞(1103)이어도 그 꼭짓점이 아니라 다음 정류장(36)을 기준으로 잡는다
    assert.ok(Math.abs(computePredictCap(METRICS, ANCHORS, 1097, 35) - (1097 + (1400 - 1097) * 0.92)) < 1e-6);
    // 구간이 400m보다 길면 최대 400m까지
    const longGap = { keys: ['35', '36'], along: { 35: 1100, 36: 2000 } };
    assert.ok(Math.abs(computePredictCap(METRICS, longGap, 1100, 35) - (1100 + 400)) < 1e-6);
    // 노선 끝을 넘지 않는다
    assert.ok(computePredictCap({ total: 1200 }, ANCHORS, 1100, 35) <= 1200);
  });

  test(`${name}: speed estimate clamps measured speed to 3~18 m/s`, () => {
    const { estimateSpeed } = loadPredictHelpers(html);
    const now = 20000;
    assert.equal(estimateSpeed(null, 500, now), 7);
    assert.equal(estimateSpeed({ along: 0, at: 5000 }, 300, now), 18);    // 20 m/s → 18
    assert.equal(estimateSpeed({ along: 0, at: 5000 }, 15, now), 3);      // 1 m/s → 3
    assert.equal(estimateSpeed({ along: 0, at: 5000 }, 0, now), 3);       // 정차 → 최저 속도
    assert.equal(estimateSpeed({ along: 0, at: 19500, speed: 12 }, 100, now), 12); // 1초 미만 간격은 기존 추정 유지
  });
}
