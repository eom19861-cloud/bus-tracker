import { test } from 'node:test';
import assert from 'node:assert/strict';
import { normalizeItem } from '../api/_lib/gyeonggi.js';

const raw = (extra = {}) => ({
  routeId: '234001245',
  routeName: 'M4108',
  flag: 'RUN',
  predictTimeSec1: 546,
  predictTimeSec2: 987,
  plateNo1: '경기77바2902',
  plateNo2: '경기77바2921',
  ...extra,
});

test('도착예정 항목에서 잔여 좌석수(remainSeatCnt1/2)를 숫자로 읽는다', () => {
  const item = normalizeItem(raw({ remainSeatCnt1: '19', remainSeatCnt2: 58 }));
  assert.equal(item.remainSeat1, 19);
  assert.equal(item.remainSeat2, 58);
  assert.equal(item.etaSec1, 546);
  assert.equal(item.plateNo1, '경기77바2902');
});

test('좌석수가 없거나 숫자가 아니면 null 로 둔다', () => {
  assert.equal(normalizeItem(raw()).remainSeat1, null);
  assert.equal(normalizeItem(raw({ remainSeatCnt1: '' })).remainSeat1, null);
  assert.equal(normalizeItem(raw({ remainSeatCnt1: '없음' })).remainSeat1, null);
  // -1 은 \"좌석 정보 없음\"을 뜻하는 값이라 0석으로 오해하지 않게 null 로 둔다.
  assert.equal(normalizeItem(raw({ remainSeatCnt1: -1 })).remainSeat1, null);
  assert.equal(normalizeItem(raw({ remainSeatCnt1: 0 })).remainSeat1, 0);
});
