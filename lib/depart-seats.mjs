// 회사 정류장을 떠나는 버스의 잔여 좌석(출발 좌석)을 고르는 순수 로직.
//
// 왜 버스위치정보 API 를 따로 보나
// - 도착예정 API 는 "그 정류장에 오기 전" 차량의 잔여 좌석만 준다. 정류장을 떠난 뒤의 좌석은 없다.
// - 버스위치정보 API 는 노선의 차량마다 지금 있는 정류소 순번(stationSeq)과 잔여 좌석(remainSeatCnt)을 준다.
//   그래서 그 차량의 순번이 회사 정류장 순번 이상이면, 그 차량이 회사 정류장에 서고 떠난 뒤라고 보고
//   그때의 잔여 좌석을 출발 좌석으로 기록한다.
// - 조회는 크론 핸들러(api/cron-history.js)가 하고, 판단은 여기서 한다(테스트 가능하게 분리).

// 정류장을 떠난 것으로 보는 여유 시간. 도착 예정 시각이 이만큼 남았을 때부터 위치를 확인한다.
export const DEPART_LEAD_MS = 30 * 1000;
// 도착 예정 시각이 지난 뒤 이 시간 안의 버스만 쫓는다(놓친 버스를 계속 조회하지 않게).
export const DEPART_FOLLOW_MS = 20 * 60 * 1000;

/**
 * 버스 위치 목록에서 그 차량이 정류장 순번 이상에 있는지 보고 출발 좌석을 고른다.
 * @param {Array<{plateNo: string, stationSeq: number|null, remainSeatCnt: number|null}>} buses
 * @param {string} plate 차량 번호
 * @param {number} staOrder 정류장의 노선 순번(명동성당 M4108 = 36)
 * @returns {{found: boolean, passed: boolean, seq: number|null, seats: number|null}}
 */
export function departSeatForBus(buses, plate, staOrder) {
  const target = String(plate || '');
  const order = Number(staOrder);
  const bus = (buses || []).find((b) => b && String(b.plateNo || '') === target);
  if (!bus) return { found: false, passed: false, seq: null, seats: null };

  const seq = Number(bus.stationSeq);
  const seatsRaw = bus.remainSeatCnt == null || bus.remainSeatCnt === '' ? NaN : Number(bus.remainSeatCnt);
  const seats = Number.isFinite(seatsRaw) && seatsRaw >= 0 ? seatsRaw : null;
  if (!Number.isFinite(seq) || !Number.isFinite(order)) {
    return { found: true, passed: false, seq: Number.isFinite(seq) ? seq : null, seats };
  }
  // 같은 순번(지금 그 정류장에 서 있음)부터가 출발 좌석이다.
  return { found: true, passed: seq >= order, seq, seats };
}

/**
 * 출발 좌석을 확인해야 할 approach 항목을 고른다.
 * 조건: 이 정류장의 버스이고, 도착 예정 시각이 코앞이거나 이미 지났고,
 *       아직 출발 좌석이 없고, 도착 예정 시각이 20분 이내다.
 * @param {{approach: object, stationId: string, now: number}} args
 * @returns {Array<{key: string, routeId: string, plate: string, atMs: number, arriveSeats: number|null, arriveAt: number}>}
 */
export function pickDepartCandidates({ approach, stationId, now = Date.now() } = {}) {
  const out = [];
  for (const [key, entry] of Object.entries(approach || {})) {
    if (!entry) continue;
    if (String(entry.stationId || '') !== String(stationId)) continue;
    if (!entry.plate) continue;
    if (entry.departSeats != null) continue;
    const arriveAt = Number(entry.arriveAt);
    if (!Number.isFinite(arriveAt)) continue;
    if (now < arriveAt - DEPART_LEAD_MS) continue;
    if (now - arriveAt > DEPART_FOLLOW_MS) continue;
    out.push({
      key,
      routeId: String(entry.routeId || ''),
      plate: String(entry.plate),
      atMs: arriveAt,
      arriveSeats: Number.isFinite(Number(entry.arriveSeats)) ? Number(entry.arriveSeats) : null,
      arriveAt,
    });
  }
  return out.sort((a, b) => a.arriveAt - b.arriveAt);
}
