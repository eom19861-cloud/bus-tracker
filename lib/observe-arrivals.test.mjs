import { test } from 'node:test';
import assert from 'node:assert/strict';
import { observeArrivals, LOCK_SEC } from './observe-arrivals.mjs';
import { gateAutoWrite } from './write-gate.mjs';
import { historyKey } from './arrival-history.mjs';

const KST = (hhmmss) => Date.parse(`2026-12-02T${hhmmss}+09:00`);
const STATION = '233001450';
const ROUTE = '234001245';
const MIN_INTERVAL = 5 * 60 * 1000;

const busArrivals = (list) => list.map(([etaSec, plate, seats]) => ({
  routeId: ROUTE,
  routeName: 'M4108',
  flag: null,
  etaSec1: etaSec,
  plateNo1: plate,
  remainSeat1: seats ?? null,
}));

// 크론 핸들러의 저장 흐름을 그대로 흉내 낸다: 관측 → 저장 판단 → (허용되면) 스냅샷 저장.
function makeRunner({ bypass = true } = {}) {
  const state = { approach: {}, history: {}, lastAutoWriteAt: 0, writes: 0 };
  let saved = null;
  return {
    state,
    get saved() {
      return saved;
    },
    poll(at, arrivals) {
      const outcome = observeArrivals({
        stationId: STATION,
        stationName: '솔빛마을.화성동탄중앙도서관',
        arrivals,
        approach: state.approach,
        history: state.history,
        now: at,
      });
      const useByPass = bypass && (outcome.justLocked || outcome.added);
      const gate = gateAutoWrite({
        now: at,
        lastAutoWriteAt: state.lastAutoWriteAt,
        auto: true,
        bypassMinInterval: useByPass,
        minIntervalMs: MIN_INTERVAL,
      });
      let wrote = false;
      if (outcome.changed && gate.allowed) {
        state.lastAutoWriteAt = at;
        state.writes += 1;
        saved = { at, history: JSON.parse(JSON.stringify(state.history)), outcome, useByPass };
        wrote = true;
      }
      return { outcome, wrote, useByPass, reason: outcome.changed ? (gate.allowed ? null : gate.reason) : 'unchanged' };
    },
  };
}

// 2026-12-02 아침 재현 타임라인.
//   05:52:50 앞차(A) 도착 시각 저장 → 05:56:20 다음 차량(B)이 처음 보여 저장(쿨타임은 05:56:20~06:01:20)
//   05:58:20 B 의 예상 시각이 60초 보정됨 → 06:00:30 B 가 90초 안으로 들어와 확정
//   확정 순간에 저장되지 않으면 다음 관측에는 B 가 이미 지나가 그 시각을 다시 볼 수 없다.
const TIMELINE = (runner) => {
  runner.poll(KST('05:52:50'), busArrivals([[0, '경기70아1001']]));
  runner.poll(KST('05:56:20'), busArrivals([[0, '경기70아1001'], [180, '경기70아1002']]));
  runner.poll(KST('05:58:20'), busArrivals([[0, '경기70아1001'], [120, '경기70아1002']]));
  return runner.poll(KST('06:00:30'), busArrivals([[0, '경기70아1001'], [LOCK_SEC, '경기70아1002']]));
};

test('확정(eta<=90초) 순간은 5분 쿨타임에 막히지 않고 바로 저장된다', () => {
  const runner = makeRunner();
  const locked = TIMELINE(runner);

  assert.equal(locked.outcome.justLocked, true);
  assert.equal(locked.useByPass, true);
  assert.equal(locked.wrote, true);
  assert.equal(locked.reason, null);

  assert.equal(runner.saved.at, KST('06:00:30'));
  const times = runner.saved.history[historyKey(STATION, ROUTE)].arrivals;
  // 확정된 뒷차 시각(06:00:30 + 90초)이 저장돼 있고, 앞차 05:52:50 기록도 남아 있다.
  assert.ok(times.includes(KST('06:02:00')), `06:02:00 missing in ${JSON.stringify(times)}`);
  assert.ok(times.includes(KST('05:52:50')), `05:52:50 missing in ${JSON.stringify(times)}`);
});

test('예전 동작(쿨타임만 적용)이면 06:00 확정 시각이 저장되지 않는다', () => {
  const runner = makeRunner({ bypass: false });
  const locked = TIMELINE(runner);

  assert.equal(locked.outcome.justLocked, true);
  assert.equal(locked.wrote, false);
  assert.equal(locked.reason, 'too-soon');

  // 마지막 저장은 05:58:20(보정값 06:00:20) 그대로이고, 확정 시각 06:02:00 은 서버 기록에 없다.
  assert.equal(runner.saved.at, KST('05:58:20'));
  const times = runner.saved.history[historyKey(STATION, ROUTE)].arrivals;
  assert.ok(!times.includes(KST('06:02:00')), `unexpected 06:02:00 in ${JSON.stringify(times)}`);
});

test('평일 수집 창 2시간(90초 간격 80회) 저장량이 상한 안에 들어온다', () => {
  const runner = makeRunner();
  let at = KST('05:00:00');
  // 5분 간격 배차 4대가 20분 안에 있도록 ETA 를 만들고 90초마다 관측한다.
  for (let poll = 0; poll < 80; poll += 1) {
    const arrivals = [];
    for (let k = 0; k < 4; k += 1) {
      const eta = 60 + k * 300 - ((poll * 90) % 300);
      if (eta >= 0 && eta <= 20 * 60) arrivals.push([eta, `경기70아10${String(k + 1).padStart(2, '0')}`]);
    }
    runner.poll(at, busArrivals(arrivals));
    at += 90 * 1000;
  }
  // 5분 쿨타임(시간당 최대 12회 = 2시간 24회) + 확정·추가 예외를 더해도 창당 40회를 넘지 않아야 한다.
  assert.ok(runner.state.writes <= 40, `writes=${runner.state.writes}`);
});

// ── 도착 전 잔여 좌석 ────────────────────────────────────────────────────────
test('도착예정 응답의 잔여 좌석을 approach 에 보관하고 history 에 남긴다', () => {
  const runner = makeRunner();
  const res = runner.poll(KST('16:14:40'), busArrivals([[20, '경기77바2902', 19]]));

  assert.equal(res.wrote, true);
  const key = `${STATION}|${ROUTE}|경기77바2902`;
  assert.equal(runner.state.approach[key].arriveSeats, 19);

  const seatDetails = runner.saved.history[historyKey(STATION, ROUTE)].seatDetails;
  const at = runner.state.approach[key].arriveAt;
  assert.deepEqual(seatDetails[String(at)], { arrive: 19, depart: null, plate: '경기77바2902' });
});

test('같은 차량의 좌석은 가장 나중 관측으로 덮어쓴다', () => {
  const runner = makeRunner();
  runner.poll(KST('16:14:40'), busArrivals([[20, '경기77바2902', 19]]));
  runner.poll(KST('16:15:10'), busArrivals([[10, '경기77바2902', 17]]));
  const key = `${STATION}|${ROUTE}|경기77바2902`;
  assert.equal(runner.state.approach[key].arriveSeats, 17);
  const seats = runner.state.history[historyKey(STATION, ROUTE)].seatDetails;
  assert.deepEqual(Object.values(seats).map((s) => s.arrive), [17]);
});
