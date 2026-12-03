import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import vm from 'node:vm';

// past-timetable.js 는 브라우저 전역(window, document, localStorage)을 쓰는 스크립트라
// 실제 파일을 그대로 vm 에 올려 recordArrivals 동작을 확인한다(복사본이 아니라 배포되는 코드).
const SOURCE = readFileSync(new URL('../past-timetable.js', import.meta.url), 'utf8');
const STORAGE_KEY = 'busTracker.pastArrivals.v1';
const KST = (hhmmss) => Date.parse(`2026-12-02T${hhmmss}+09:00`);
const STATION = '233001450';
const ROUTE = '234001245';

function loadApp({ now = KST('05:57:30'), seed = null } = {}) {
  const clock = { now };
  class FakeDate extends Date {
    static now() {
      return clock.now;
    }
  }
  const memory = new Map();
  if (seed) memory.set(STORAGE_KEY, JSON.stringify(seed));
  const localStorage = {
    getItem: (k) => (memory.has(k) ? memory.get(k) : null),
    setItem: (k, v) => memory.set(k, String(v)),
  };
  const window = {};
  const document = {
    addEventListener() {},
    querySelector: () => null,
    head: { appendChild() {} },
    body: { appendChild() {} },
    createElement: () => ({ style: {}, appendChild() {}, addEventListener() {} }),
  };
  const context = vm.createContext({ window, document, localStorage, Date: FakeDate, console, JSON, Intl, Math, Number, String, Array, Object, Promise, Set, Map });
  vm.runInContext(SOURCE, context, { filename: 'past-timetable.js' });
  return {
    clock,
    api: window.PastTimetable,
    recordArrivals: (arrivals, station = STATION) => window.PastTimetable.recordArrivals(station, arrivals),
    stored: () => JSON.parse(memory.get(STORAGE_KEY) || '{}'),
    list: (station = STATION, route = ROUTE) =>
      JSON.parse(memory.get(STORAGE_KEY) || '{}')[`${station}:${route}`] || [],
  };
}

const bus = ({ etaSec1, plateNo1, etaSec2 = null, plateNo2 = null, seats = null }) => ({
  routeId: ROUTE,
  routeName: 'M4108',
  flag: null,
  etaSec1,
  etaSec2,
  plateNo1,
  plateNo2,
  remainSeat1: seats,
  remainSeat2: null,
});

test('같은 버스를 더 가까운 시점에 보면 예상 시각을 최신값으로 고친다(05:59 → 06:01)', () => {
  const app = loadApp({ now: KST('05:57:30') });
  // 05:57:30 관측: 90초 뒤(05:59:00) 도착 예정 — 화면에 05:59 이 먼저 찍힌다.
  app.recordArrivals([bus({ etaSec1: 90, plateNo1: '경기70아1002' })]);
  assert.equal(app.list()[0].t, KST('05:59:00'));

  // 06:00:00 관측: 같은 차량이 아직 90초 뒤(06:01:30) — 예전 코드는 3분 안이라 무시해 05:59 이 남았다.
  app.clock.now = KST('06:00:00');
  app.recordArrivals([bus({ etaSec1: 90, plateNo1: '경기70아1002', seats: 7 })]);

  const list = app.list();
  assert.equal(list.length, 1, JSON.stringify(list));
  assert.equal(list[0].t, KST('06:01:30'));
  assert.equal(list[0].seats, 7);
  assert.equal(list[0].plate, '경기70아1002');
});

test('차량 번호가 다르면 3분 안이어도 다른 버스로 따로 남긴다', () => {
  const app = loadApp({ now: KST('05:57:30') });
  app.recordArrivals([bus({ etaSec1: 90, plateNo1: '경기70아1001' })]);
  app.clock.now = KST('05:59:30');
  app.recordArrivals([bus({ etaSec1: 90, plateNo1: '경기70아1002' })]);
  const list = app.list();
  assert.equal(list.length, 2, JSON.stringify(list));
  assert.deepEqual(list.map((x) => x.t).sort(), [KST('05:59:00'), KST('06:01:00')]);
});

test('같은 응답의 두 번째 차량(etaSec2)도 기록한다', () => {
  const app = loadApp({ now: KST('05:57:30') });
  app.recordArrivals([bus({ etaSec1: 30, plateNo1: '경기70아1001', etaSec2: 80, plateNo2: '경기70아1002' })]);
  const list = app.list();
  assert.equal(list.length, 2, JSON.stringify(list));
  assert.deepEqual(list.map((x) => x.plate).sort(), ['경기70아1001', '경기70아1002']);
});

test('옛 { t, seats } 형식 항목도 그대로 이어서 갱신한다', () => {
  const app = loadApp({
    now: KST('06:00:00'),
    seed: { [`${STATION}:${ROUTE}`]: [{ t: KST('05:59:00'), seats: 12 }] },
  });
  app.recordArrivals([bus({ etaSec1: 90, plateNo1: '경기70아1002', seats: 3 })]);
  const list = app.list();
  assert.equal(list.length, 1, JSON.stringify(list));
  assert.equal(list[0].t, KST('06:01:30'));
  assert.equal(list[0].seats, 3);
  assert.equal(list[0].plate, '경기70아1002');
});

test('90초를 넘는 예상 도착은 적지 않는다(기존 규칙 유지)', () => {
  const app = loadApp({ now: KST('05:57:30') });
  app.recordArrivals([bus({ etaSec1: 600, plateNo1: '경기70아1001' })]);
  assert.equal(app.list().length, 0);
});

// ── 좌석수 표시 · 수집 시간대 ────────────────────────────────────────────────
const WORK = '101000337';

test('도착 전 잔여 좌석을 기록에 남긴다', () => {
  const app = loadApp({ now: KST('16:14:40') });
  app.recordArrivals([bus({ etaSec1: 20, plateNo1: '경기77바2902', seats: 19 })], WORK);
  const item = app.list(WORK)[0];
  assert.equal(item.arriveSeats, 19);
  assert.equal(item.departSeats, null);
});

test('좌석 표시는 도착→출발, 도착만, 출발만을 구분한다', () => {
  const app = loadApp();
  assert.equal(app.api.seatLabel({ arrive: 19, depart: 5 }), '19→5석');
  assert.equal(app.api.seatLabel({ arrive: 19 }), '19석');
  assert.equal(app.api.seatLabel({ depart: 5 }), '5석');
  assert.equal(app.api.seatLabel({}), '');
  assert.equal(app.api.seatLabel({ arrive: 0 }), '0석');
});

test('좌즈 값이 null/undefined 이면 0석으로 표시하지 않는다', () => {
  const app = loadApp();
  assert.deepEqual({ ...app.api.seatFields({ seats: null }) }, { arrive: null, depart: null });
  assert.deepEqual({ ...app.api.seatFields({}) }, { arrive: null, depart: null });
  assert.equal(app.api.seatLabel({ arrive: null, depart: null }), '');
  assert.deepEqual({ ...app.api.seatFields({ seats: 12 }) }, { arrive: 12, depart: null });
  assert.equal(app.api.seatLabel({ arrive: 19, depart: 5 }), '19→5석');
  assert.equal(app.api.seatLabel({ arrive: 0, depart: 0 }), '0→0석');
});

test('수집 시간대: 회사 정류장은 16·17·18시, 집 정류장은 5·6시만 보여 준다', () => {
  const app = loadApp();
  const work = app.api.collectionWindow(WORK, '');
  assert.deepEqual([...work.hours], [16, 17, 18]);
  assert.equal(work.role, 'work');
  assert.match(work.label, /16:00~19:00/);

  const home = app.api.collectionWindow(STATION, '');
  assert.deepEqual([...home.hours], [5, 6]);
  assert.equal(home.role, 'home');
  assert.match(home.label, /05:30~07:00/);

  // 팝업에서 넘겨준 role 이 있으면 정류장 ID 보다 우선한다.
  assert.deepEqual([...app.api.collectionWindow('999999999', 'home').hours], [5, 6]);
  // 수집 시간대가 없는 정류장은 시간 목록이 비어 있다(실제 기록 시간만 화면에서 채운다).
  assert.deepEqual([...app.api.collectionWindow('999999999', '').hours], []);
});
