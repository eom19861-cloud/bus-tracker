// 정류장 도착예정 응답을 approach(진행 중인 버스)와 history(도착 기록)에 반영하는 순수 로직.
// 크론 핸들러(api/cron-history.js)가 네트워크 조회만 하고 판단은 여기서 한다(테스트 가능하게 분리).
import { recordArrival } from './arrival-history.mjs';

// 90초 간격 조회에서도 버스를 놓치지 않도록, 20분 안 버스는 바로 기록한다.
export const CAPTURE_SEC = 20 * 60;
// 이 시간보다 오래된 approach 항목은 지운다.
export const APPROACH_KEEP_MS = 40 * 60 * 1000;
// 이 시간 안으로 들어오면 도착 시각이 확정됐다고 본다(저장은 쿨타임을 건너뛰고 바로 한다).
export const LOCK_SEC = 90;
// 이미 잡은 예상 시각보다 60초 이상 보정되면 저장할 가치가 있는 변화로 본다.
export const ETA_CORRECTION_SEC = 60;

/**
 * 도착 정보를 관측해 approach 와 history 에 반영한다.
 * @param {object} args
 * @param {string} args.stationId
 * @param {string} [args.stationName]
 * @param {Array} args.arrivals 경기도 도착예정 API 의 arrivals 배열
 * @param {object} args.approach state.approach (키: `정류장|노선|차량번호`)
 * @param {object} args.history state.history
 * @param {number} [args.now] 테스트용 현재 시각
 * @returns {{changed: boolean, recorded: number, justLocked: boolean, added: boolean}}
 */
export function observeArrivals({ stationId, stationName, arrivals, approach, history, now = Date.now() } = {}) {
  let changed = false;
  let recorded = 0;
  let justLocked = false;
  let addedAny = false;

  for (const a of arrivals || []) {
    if (!a || a.flag === 'STOP') continue;
    const candidates = [
      { plate: a.plateNo1, eta: a.etaSec1, seats: a.remainSeat1 },
      { plate: a.plateNo2, eta: a.etaSec2, seats: a.remainSeat2 },
    ];
    for (const c of candidates) {
      if (!c.plate || c.eta == null || !Number.isFinite(c.eta) || c.eta < 0 || c.eta > CAPTURE_SEC) continue;
      const key = `${stationId}|${a.routeId}|${c.plate}`;
      const prev = approach[key];
      // 더 가까워진 관측이 더 정확하다. 이미 90초 안으로 잠긴 시각은 유지한다.
      const closer = !prev || (!prev.locked && c.eta <= prev.eta + 30);
      const eta = closer ? c.eta : prev.eta;
      const arriveAt = closer ? now + Math.round(c.eta) * 1000 : prev.arriveAt;
      // 도착 전 잔여 좌석(도착예정 API). 버스가 가까워질수록 최신 관측으로 덮어쓴다.
      const observedSeats = Number.isFinite(c.seats) ? c.seats : null;
      const arriveSeats = observedSeats == null ? (prev?.arriveSeats ?? null) : observedSeats;
      // 이번 관측에서 처음으로 90초 안에 들어온 순간 = 확정 시점(놓치면 다시 못 본다).
      const freshlyLocked = c.eta <= LOCK_SEC && !prev?.locked;
      const locked = Boolean(prev?.locked) || c.eta <= LOCK_SEC;

      if (!prev || freshlyLocked) changed = true;
      else if (closer && Math.abs(eta - prev.eta) >= ETA_CORRECTION_SEC) changed = true;
      if (freshlyLocked) justLocked = true;

      approach[key] = {
        stationId: String(stationId),
        routeId: String(a.routeId),
        routeName: a.routeName || prev?.routeName || a.routeId,
        stationName: stationName || prev?.stationName || '',
        plate: c.plate,
        eta,
        arriveAt,
        arriveSeats,
        departSeats: prev?.departSeats ?? null,
        lastTs: now,
        locked,
      };

      // 같은 차량만 갱신하도록 차량 번호를 함께 넘긴다.
      const result = recordArrival(history, {
        stationId: String(stationId),
        routeId: String(a.routeId),
        routeName: approach[key].routeName,
        stationName: approach[key].stationName,
        atMs: arriveAt,
        plate: c.plate,
        arriveSeats,
        now,
      });
      if (result.added) {
        changed = true;
        recorded += 1;
        addedAny = true;
      }
    }
  }

  for (const [key, prev] of Object.entries(approach)) {
    if (now - prev.lastTs > APPROACH_KEEP_MS) {
      delete approach[key];
      changed = true;
    }
  }

  return { changed, recorded, justLocked, added: addedAny };
}
