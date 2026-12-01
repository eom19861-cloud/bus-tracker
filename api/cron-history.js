// 즐겨찾기 정류장의 버스 도착을 주기적으로 관측해 Blob(state.json)에 쌓는다.
//
// Blob 사용량 원칙 (Hobby: Advanced Operations 월 2,000건, 이 코드의 안전 상한 1,500건)
// - 호출 1회당 get 1회(state.json), put 은 "저장할 변화가 있을 때"만 1회.
// - 예전에는 매 호출마다 approach·history 를 각각 put 해서 하루 수천 건을 썼다(90초 주기 × 2회 put).
//   지금은 GitHub Action 이 평일 아침(05:00~07:00 KST)·저녁(16:00~18:00 KST) 창에서 90초 간격으로 호출하고,
//   저장은 변화가 있을 때만 일어난다(일반 변화는 5분 쿨타임).
// - 확정 시점(eta <= 90초)과 새 버스 추가는 쿨타임을 건너뛰고 바로 저장한다. 놓치면 그 시각을 다시 볼 수 없다.
//   사용량 계산(평일 4시간 창 × 2회/일, 90초 간격 = 160회/일):
//   일반 저장은 5분 쿨타임으로 시간당 최대 12회(하루 최대 48회), 여기에 창마다 몇 번뿐인
//   확정·추가 저장(실측 창당 12~15회)을 더해도 월 1,200~1,400회로 1,500건 상한 안에 들어온다.
//
// 정류장별 수집 시간대 (집은 아침, 회사는 저녁)
// - 05:00~06:59 KST: role 'home' 정류장만 조회·관측
// - 16:00~17:59 KST: role 'work' 정류장만 조회·관측
// - 그 외 시각: 크론 지연·수동 호출 등으로 왔더라도 정류장 조회 없이 바로 skipped 로 끝낸다.
import { fetchStationArrivalsServer } from './_lib/gyeonggi.js';
import { getState, saveState, storeReady } from './_lib/store.js';
import { collectionRoleAt, kstHour } from '../lib/collection-window.mjs';
import { observeArrivals } from '../lib/observe-arrivals.mjs';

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

  // 수집 창(평일 05~07시 / 16~18시 KST) 밖이면 상태를 읽지도, 정류장을 조회하지도 않는다.
  // (지연된 크론이나 수동 호출이 시간외 데이터를 쌓지 않게 한다. Blob get 도 아낀다.)
  const windowRole = collectionRoleAt();
  if (!windowRole) {
    return res.status(200).json({
      ok: true,
      skipped: true,
      reason: 'outside collection window',
      kstHour: kstHour(),
      windows: ['05:00-07:00 KST home', '16:00-18:00 KST work'],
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
      results.push({ stationId: st.stationId, arrivals: arrivals.length, recorded: outcome.recorded });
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
