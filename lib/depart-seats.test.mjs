import { test } from 'node:test';
import assert from 'node:assert/strict';
import {
  departSeatForBus,
  pickDepartCandidates,
  DEPART_FOLLOW_MS,
} from './depart-seats.mjs';

const KST = (hhmmss) => Date.parse(`2026-12-02T${hhmmss}+09:00`);
const WORK = '101000337';

// 명동성당은 M4108(234001245) 노선의 36번째 정류장이다.
const STA_ORDER = 36;

const bus = (plateNo, stationSeq, remainSeatCnt = 5) => ({ plateNo, stationSeq, remainSeatCnt });

test('차량이 회사 정류장 순번에 이르면 그 잔여 좌석을 출발 좌석으로 준다', () => {
  assert.deepEqual(departSeatForBus([bus('경기77바2902', 36, 5)], '경기77바2902', STA_ORDER), {
    found: true, passed: true, seq: 36, seats: 5,
  });
  // 회사 정류장을 지난 뒤(다음 경유지 37·38)에도 출발 좌석으로 본다.
  assert.deepEqual(departSeatForBus([bus('경기77바2902', 38, 3)], '경기77바2902', STA_ORDER), {
    found: true, passed: true, seq: 38, seats: 3,
  });
});

test('아직 회사 정류장 앞이면 출발 좌석으로 보지 않는다', () => {
  const res = departSeatForBus([bus('경기77바2902', 34, 19)], '경기77바2902', STA_ORDER);
  assert.equal(res.found, true);
  assert.equal(res.passed, false);
  assert.equal(res.seats, 19); // 좌석값은 읽되 passed=false 라 쓰지 않는다
});

test('위치 목록에 차량이 없으면 found=false', () => {
  assert.deepEqual(departSeatForBus([bus('경기77바2901', 40)], '경기77바2902', STA_ORDER), {
    found: false, passed: false, seq: null, seats: null,
  });
});

test('잔여 좌석 값이 없으면 seats=null 로 두고 기록하지 않는다', () => {
  const res = departSeatForBus([{ plateNo: '경기77바2902', stationSeq: 37, remainSeatCnt: null }], '경기77바2902', STA_ORDER);
  assert.equal(res.passed, true);
  assert.equal(res.seats, null);
});

test('출발 좌석을 확인할 버스만 고른다(도착 전·다른 정류장·이미 확인됨 제외)', () => {
  const now = KST('16:15:00');
  const approach = {
    [`${WORK}|234001245|경기77바2902`]: {
      stationId: WORK, routeId: '234001245', plate: '경기77바2902',
      arriveAt: KST('16:14:40'), arriveSeats: 19, lastTs: now,
    },
    // 아직 5분 남은 버스 — 위치를 봐도 회사 정류장 앞이다.
    [`${WORK}|234001245|경기77바2921`]: {
      stationId: WORK, routeId: '234001245', plate: '경기77바2921',
      arriveAt: KST('16:20:00'), arriveSeats: 40, lastTs: now,
    },
    // 이미 출발 좌석을 적은 버스.
    [`${WORK}|234001245|경기77바2936`]: {
      stationId: WORK, routeId: '234001245', plate: '경기77바2936',
      arriveAt: KST('16:10:00'), arriveSeats: 30, departSeats: 12, lastTs: now,
    },
    // 집 정류장 버스.
    [`233001450|234001245|경기70아1001`]: {
      stationId: '233001450', routeId: '234001245', plate: '경기70아1001',
      arriveAt: KST('16:14:00'), arriveSeats: 7, lastTs: now,
    },
  };
  const picked = pickDepartCandidates({ approach, stationId: WORK, now });
  assert.deepEqual(picked.map((c) => c.plate), ['경기77바2902']);
  assert.equal(picked[0].atMs, KST('16:14:40'));
  assert.equal(picked[0].arriveSeats, 19);
});

test('도착 예정 시각이 20분 넘게 지난 버스는 더 쫓지 않는다', () => {
  const now = KST('16:40:00');
  const approach = {
    [`${WORK}|234001245|경기77바2902`]: {
      stationId: WORK, routeId: '234001245', plate: '경기77바2902',
      arriveAt: now - DEPART_FOLLOW_MS - 60 * 1000, arriveSeats: 19, lastTs: now,
    },
  };
  assert.equal(pickDepartCandidates({ approach, stationId: WORK, now }).length, 0);
});
