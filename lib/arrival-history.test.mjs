import { test } from 'node:test';
import assert from 'node:assert/strict';
import { recordArrival, historyKey, HISTORY_KEEP_MS, PLATE_MATCH_MS } from './arrival-history.mjs';

const KST = (hhmmss) => Date.parse(`2026-12-02T${hhmmss}+09:00`);
const A = '234001245';

function emptyStore() {
  return {};
}

function arrivals(store, station = '233001450', route = A) {
  return store[historyKey(station, route)]?.arrivals || [];
}

test('배차 5분 간격의 다른 차량은 따로 기록된다', () => {
  const store = emptyStore();
  const now = KST('05:52:50');
  // 앞차: 05:52:50 도착 예정, 이후 더 정확한 관측 05:52:41
  assert.deepEqual(recordArrival(store, {
    stationId: '233001450', routeId: A, atMs: KST('05:52:50'), plate: '경기70아1001', now,
  }), { added: true, updated: false });
  // 뒷차: 8분 안(5분 뒤)에 오는 다른 차량 — 예전 코드는 이 시각으로 앞차 기록을 덮어썼다.
  const second = recordArrival(store, {
    stationId: '233001450', routeId: A, atMs: KST('05:58:10'), plate: '경기70아1002', now,
  });
  assert.deepEqual(second, { added: true, updated: false });
  assert.deepEqual(arrivals(store), [KST('05:52:50'), KST('05:58:10')]);
});

test('같은 차량의 더 정확한 관측은 그 차량의 시각만 갱신한다', () => {
  const store = emptyStore();
  const t0 = KST('05:52:50');
  recordArrival(store, { stationId: '233001450', routeId: A, atMs: t0, plate: '경기70아1001', now: t0 });
  recordArrival(store, { stationId: '233001450', routeId: A, atMs: KST('05:58:10'), plate: '경기70아1002', now: t0 });

  // 05:59:50 에 앞차를 다시 봤고 예상 도착이 06:01:30 으로 보정됐다.
  const refined = recordArrival(store, {
    stationId: '233001450', routeId: A, atMs: KST('06:01:30'), plate: '경기70아1001', now: KST('05:59:50'),
  });
  assert.deepEqual(refined, { added: false, updated: true });
  assert.deepEqual(arrivals(store), [KST('05:58:10'), KST('06:01:30')]);
  assert.equal(store[historyKey('233001450', A)].plateArrivals['경기70아1001'], KST('06:01:30'));
});

test('2026-12-02 사고 재현: 05:52:50 기록 뒤 06:01 차량이 사라지지 않는다', () => {
  const store = emptyStore();
  const at = KST('05:52:50');
  recordArrival(store, { stationId: '233001450', routeId: A, atMs: at, plate: '경기70아1001', now: at });
  // 06:00:30 에 다음 차량이 90초 뒤 도착으로 관측됐다(예전 코드: 8분 창에 걸려 앞 기록을 덮어씀).
  recordArrival(store, {
    stationId: '233001450', routeId: A, atMs: KST('06:02:00'), plate: '경기70아1002', now: KST('06:00:30'),
  });
  assert.deepEqual(arrivals(store), [KST('05:52:50'), KST('06:02:00')]);
  assert.equal(arrivals(store).length, 2);
});

test('차량 번호가 없는 옛 기록과 하위 호환: 2분 안이면 같은 버스로 갱신한다', () => {
  const store = emptyStore();
  const t0 = KST('05:50:00');
  recordArrival(store, { stationId: '233001450', routeId: A, atMs: t0, now: t0 });
  const again = recordArrival(store, {
    stationId: '233001450', routeId: A, atMs: KST('05:51:00'), now: KST('05:50:30'),
  });
  assert.deepEqual(again, { added: false, updated: true });
  assert.deepEqual(arrivals(store), [KST('05:51:00')]);
});

test('아직 차량이 밝혀지지 않은 기록은 처음 본 차량이 이어받는다', () => {
  const store = emptyStore();
  const t0 = KST('05:50:00');
  recordArrival(store, { stationId: '233001450', routeId: A, atMs: t0, now: t0 });
  const claimed = recordArrival(store, {
    stationId: '233001450', routeId: A, atMs: KST('05:50:40'), plate: '경기70아1001', now: KST('05:50:20'),
  });
  assert.deepEqual(claimed, { added: false, updated: true });
  assert.equal(arrivals(store).length, 1);
  assert.equal(store[historyKey('233001450', A)].plateArrivals['경기70아1001'], KST('05:50:40'));
});

test('오래된 기록과 차량별 보조 맵을 정리한다', () => {
  const store = emptyStore();
  const old = Date.now() - HISTORY_KEEP_MS - 24 * 60 * 60 * 1000;
  store[historyKey('233001450', A)] = {
    stationId: '233001450',
    routeId: A,
    arrivals: [old],
    plateArrivals: { 경기70아9999: old },
  };
  const now = Date.now();
  recordArrival(store, { stationId: '233001450', routeId: A, atMs: now + 60000, plate: '경기70아1001', now });
  const entry = store[historyKey('233001450', A)];
  assert.deepEqual(entry.arrivals, [now + 60000]);
  assert.deepEqual(Object.keys(entry.plateArrivals), ['경기70아1001']);
});

test('25분이 지난 같은 차량은 새 기록으로 본다', () => {
  const store = emptyStore();
  const t0 = KST('05:00:00');
  recordArrival(store, { stationId: '233001450', routeId: A, atMs: t0, plate: '경기70아1001', now: t0 });
  const later = t0 + PLATE_MATCH_MS + 60 * 1000;
  const res = recordArrival(store, {
    stationId: '233001450', routeId: A, atMs: later + 60000, plate: '경기70아1001', now: later,
  });
  assert.deepEqual(res, { added: true, updated: false });
  assert.equal(arrivals(store).length, 2);
});
