// 즐겨찾기 정류장의 버스 도착을 주기적으로 관측해 Blob(state.json)에 쌓는다.
//
// Blob 사용량 원칙 (Hobby: Advanced Operations 월 2,000건, 이 코드의 안전 상한 1,500건)
// - 호출 1회당 get 1회(state.json), put 은 "저장할 변화가 있을 때"만 1회.
// - 예전에는 매 호출마다 approach·history 를 각각 put 해서 하루 수천 건을 썼다(90초 주기 × 2회 put).
//   지금은 GitHub Action 이 평일 아침(05:30~07:00 KST)·저녁(16:00~19:00 KST) 창에서 90초 간격으로 호출하고,
//   저장은 변화가 있을 때만 일어난다(일반 변화는 5분 쿨타임).
// - 확정 시점(eta <= 90초)과 새 버스 추가는 쿨타임을 건너뛰고 바로 저장한다. 놓치면 그 시각을 다시 볼 수 없다.
//   사용량 계산(평일 1.5시간 + 3시간 창, 90초 간격 = 180회/일):
//   일반 저장은 5분 쿨타임으로 시간당 최대 12회, 여기에 창마다 확정·추가 저장이 더해진다.
//   2026-12-04 06:42 실측 state.writes.count = 122(12월 1~4일, 창 7번) → 창당 15~20회.
//   새 창(1.5시간 + 3시간)에서도 월 1,000~1,300회 수준으로 1,500건 상한 안에 들어온다.
//   상한에 닿으면 saveState 가 저장을 건너뛰고 응답에 reason 'budget' 을 남긴다(수집은 계속되지만 이력이 덜 쌓인다).
//
// 정류장별 수집 시간대 (집은 아침, 회사는 저녁 · 평일만)
// - 05:30~06:59 KST: role 'home' 정류장만 조회·관측
// - 16:00~18:59 KST: role 'work' 정류장만 조회·관측
// - 그 외 시각과 토·일: 크론 지연·수동 호출 등으로 왔더라도 정류장 조회 없이 바로 skipped 로 끝낸다.
//
// 좌석수 (2026-12-02 추가)
// - 도착 전 잔여 좌석: 도착예정 API 의 remainSeatCnt 를 그대로 받아 history.seatDetails 에 남긴다(추가 호출 없음).
// - 출발 후 잔여 좌석: 도착예정 API 로는 알 수 없어, 회사 정류장(role 'work')에서 그 차량이 정류장 순번 이상으로
//   간 것을 버스위치정보 API 로 확인해 잔여 좌석을 읽는다(lib/depart-seats.mjs).
//   차량이 회사 정류장을 지나는 몇 분에만 노선당 1회씩 불린다(위치 60초 캐시, 정류소 순번 6시간 캐시).
import { fetchStationArrivalsServer, fetchStationSeqOnRoute, fetchBusLocationsServer } from './_lib/gyeonggi.js';
import { getState, saveState, storeReady } from './_lib/store.js';
import {
  collectionRoleAt,
  kstHour,
  COLLECTION_WINDOWS,
  collectionWindowLabel,
} from '../lib/collection-window.mjs';
import { observeArrivals } from '../lib/observe-arrivals.mjs';
import { pickDepartCandidates, departSeatForBus } from '../lib/depart-seats.mjs';
import { recordSeatDetail } from '../lib/arrival-history.mjs';

function authorized(req) {
  const secret = (process.env.CRON_SECRET || '').trim();
  if (!secret) {
    return req.headers['x-vercel-cron'] === '1';
  }
  const auth = req.headers.authorization || '';
  if (auth === `Bearer ${secret}`) return true;
  if (req.query?.secret === secret) return true;
  if (req.headers['x-vercel-cron'] === '1') return true;
  return false;
}

/**
 * 회사 정류장을 떠나는 버스의 잔여 좌석(출발 좌석)을 버스위치정보 API 로 확인해 history 에 붙인다.
 * 도착예정 API 로는 정류장을 떠난 뒤의 좌석을 알 수 없어서, 차량이 회사 정류장 순번 이상으로 간 것을 보고 읽는다.
 * @returns {Promise<{candidates: number, recorded: number, changed: boolean, routes: Array}>}
 */
async function collectDepartSeats({ station, approach, history, now }) {
  const stationId = String(station.stationId);
  const candidates = pickDepartCandidates({ approach, stationId, now });
  if (!candidates.length) return { candidates: 0, recorded: 0, changed: false };

  const byRoute = new Map();
  for (const c of candidates) {
    if (!c.routeId) continue;
    if (!byRoute.has(c.routeId)) byRoute.set(c.routeId, []);
    byRoute.get(c.routeId).push(c);
  }

  let recorded = 0;
  let changed = false;
  const routes = [];
  for (const [routeId, list] of byRoute) {
    const staOrder = await fetchStationSeqOnRoute(routeId, stationId);
    if (staOrder == null) {
      // 이 노선이 정류장을 지나지 않거나 순번을 못 받음(Action 로그에서 원인을 볼 수 있게 남긴다).
      routes.push({ routeId, staOrder: null });
      continue;
    }
    const { buses, error, rateLimited } = await fetchBusLocationsServer(routeId);
    if (error) {
      routes.push({ routeId, staOrder, error });
      if (rateLimited) break;
      continue;
    }
    let hitCount = 0;
    for (const c of list) {
      const hit = departSeatForBus(buses, c.plate, staOrder);
      if (!hit.found || !hit.passed || hit.seats == null) continue;
      const res = recordSeatDetail(history, {
        stationId,
        routeId,
        atMs: c.atMs,
        arrive: c.arriveSeats,
        depart: hit.seats,
        plate: c.plate,
        now,
      });
      if (res.updated) {
        recorded += 1;
        changed = true;
        hitCount += 1;
      }
      approach[c.key].departSeats = hit.seats;
      approach[c.key].departAt = now;
    }
    routes.push({ routeId, staOrder, buses: buses.length, hit: hitCount });
  }

  return { candidates: candidates.length, recorded, changed, routes };
}

export default async function handler(req, res) {
  res.setHeader('Access-Control-Allow-Origin', '*');

  if (req.method !== 'GET' && req.method !== 'POST') {
    return res.status(405).json({ error: 'Method not allowed' });
  }
  if (!authorized(req)) {
    return res.status(401).json({ error: 'Unauthorized' });
  }
  if (!storeReady()) {
    return res.status(503).json({ error: 'Blob store not configured' });
  }

  // 수집 창(평일 05:30~07:00 / 16:00~19:00 KST) 밖이면 상태를 읽지도, 정류장을 조회하지도 않는다.
  // (지연된 크론이나 수동 호출이 시간외 데이터를 쌓지 않게 한다. Blob get 도 아낀다.)
  const windowRole = collectionRoleAt();
  if (!windowRole) {
    return res.status(200).json({
      ok: true,
      skipped: true,
      reason: 'outside collection window',
      kstHour: kstHour(),
      windows: COLLECTION_WINDOWS.map(collectionWindowLabel),
      at: new Date().toISOString(),
    });
  }

  try {
    const state = await getState();
    const stations = Array.isArray(state.watchlist?.stations) ? state.watchlist.stations : [];
    const routeIdSet = new Set((state.watchlist?.routeIds || []).map(String).filter(Boolean));

    if (!stations.length) {
      return res.status(200).json({
        ok: true,
        skipped: true,
        reason: 'watchlist empty — 앱에서 집/회사 즐겨찾기를 한 번 저장하면 수집이 시작됩니다.',
        at: new Date().toISOString(),
      });
    }

    // 이번 시간대에 해당하는 role 의 정류장만 관측한다.
    const windowStations = stations.filter((s) => s.role === windowRole);
    if (!windowStations.length) {
      return res.status(200).json({
        ok: true,
        skipped: true,
        reason: `no '${windowRole}' station in watchlist`,
        kstHour: kstHour(),
        at: new Date().toISOString(),
      });
    }

    const approach = state.approach || {};
    const history = state.history || {};
    const results = [];
    let changed = false;
    let recorded = 0;
    // 확정 시점·새 버스 추가가 있으면 5분 쿨타임을 건너뛰고 바로 저장한다.
    let bypassMinInterval = false;

    for (const st of windowStations) {
      const { arrivals, error, rateLimited } = await fetchStationArrivalsServer(
        st.stationId,
        routeIdSet.size ? routeIdSet : null
      );
      if (error) {
        results.push({ stationId: st.stationId, error, rateLimited: !!rateLimited });
        if (rateLimited) break;
        continue;
      }
      const outcome = observeArrivals({
        stationId: String(st.stationId),
        stationName: st.name,
        arrivals,
        approach,
        history,
      });
      if (outcome.changed) changed = true;
      if (outcome.justLocked || outcome.added) bypassMinInterval = true;
      recorded += outcome.recorded;
      const stationResult = { stationId: st.stationId, arrivals: arrivals.length, recorded: outcome.recorded };

      // 회사 정류장은 버스가 떠난 뒤의 잔여 좌석(출발 좌석)도 이어서 확인한다.
      if (st.role === 'work') {
        try {
          const dep = await collectDepartSeats({
            station: st,
            approach,
            history,
            now: Date.now(),
          });
          stationResult.depart = dep;
          recorded += dep.recorded;
          if (dep.changed) {
            changed = true;
            bypassMinInterval = true;
          }
        } catch (err) {
          stationResult.departError = String(err?.message || err);
        }
      }

      results.push(stationResult);
    }

    state.approach = approach;
    state.history = history;
    const save = await saveState(state, { changed, auto: true, bypassMinInterval });

    return res.status(200).json({
      ok: true,
      windowRole,
      stations: results,
      recorded,
      bypassMinInterval,
      historyKeys: Object.keys(history).length,
      approachKeys: Object.keys(approach).length,
      wrote: save.written,
      putReason: save.written ? undefined : save.reason,
      puts: save.count,
      at: new Date().toISOString(),
    });
  } catch (err) {
    return res.status(500).json({ error: String(err?.message || err) });
  }
}
