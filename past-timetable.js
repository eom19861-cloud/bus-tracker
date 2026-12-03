(() => {
  const STORAGE_KEY = 'busTracker.pastArrivals.v1';
  const DOW = ['일', '월', '화', '수', '목', '금', '토'];
  // 열은 '가장 최근 날짜(또는 오늘)'부터 4주치를 보여 준다.
  const COLUMN_COUNT = 4;

  // 수집 시간대 (lib/collection-window.mjs 와 같은 규칙).
  // 집 정류장은 평일 아침에만, 회사 정류장은 평일 저녁에만 도착을 수집한다.
  // 수집하지 않는 시간대를 시간 버튼으로 보여 주면 "그 시간에 버스가 안 왔다"로 오해하기 쉬워서 감춘다.
  // 집은 05:30 부터라 5시 버튼은 05:30~05:59 기록만 담는다.
  const COLLECTION_ROLES = {
    home: { startHour: 5, endHour: 7, label: '평일 출근 05:30~07:00' },
    work: { startHour: 16, endHour: 19, label: '평일 퇴근 16:00~19:00 · 잔여 좌석(도착→출발)' },
  };
  const STATION_ROLE_BY_ID = {
    '233001450': 'home', // 솔빛마을.화성동탄중앙도서관
    '101000337': 'work', // 명동성당
  };

  const state = {
    open: false,
    loading: false,
    error: null,
    payload: null,
    stationId: '',
    stationName: '',
    role: '',
    routeId: '',
    preferRouteIds: [],
    dow: 0,
    hour: 0,
    highlighted: null,
  };

  function $(sel, root = document) {
    return root.querySelector(sel);
  }

  function escapeHtml(s) {
    return String(s ?? '')
      .replace(/&/g, '&amp;')
      .replace(/</g, '&lt;')
      .replace(/>/g, '&gt;')
      .replace(/"/g, '&quot;');
  }

  function kstParts(date = new Date()) {
    const raw = new Intl.DateTimeFormat('en-US', {
      timeZone: 'Asia/Seoul',
      year: 'numeric',
      month: '2-digit',
      day: '2-digit',
      hour: '2-digit',
      minute: '2-digit',
      hour12: false,
      weekday: 'short',
    }).formatToParts(date);
    const pick = (type) => raw.find((p) => p.type === type)?.value;
    const weekdayMap = { Sun: 0, Mon: 1, Tue: 2, Wed: 3, Thu: 4, Fri: 5, Sat: 6 };
    let hour = Number(pick('hour'));
    if (hour === 24) hour = 0;
    return {
      year: Number(pick('year')),
      month: Number(pick('month')),
      day: Number(pick('day')),
      hour,
      minute: Number(pick('minute')),
      dow: weekdayMap[pick('weekday')] ?? 0,
    };
  }

  function isoFromParts(p) {
    return `${p.year}-${String(p.month).padStart(2, '0')}-${String(p.day).padStart(2, '0')}`;
  }

  // 선택한 요일의 가장 최근 날짜(오늘이 그 요일이면 오늘)부터 한 주 간격으로 열을 만든다.
  //   수요일 화면 → 오늘(11.25.), 1주 전, 2주 전, 3주 전
  //   월요일 화면 → 이번 주 월요일(11.23.), 1주 전, 2주 전, 3주 전
  //   금요일 화면 → 지난 금요일(11.20.), 그 전주, ... (아직 오지 않은 날짜는 넣지 않는다)
  function buildColumns(now = kstParts()) {
    const baseDaysAgo = (now.dow - state.dow + 7) % 7;
    const todayMs = Date.parse(`${isoFromParts(now)}T12:00:00+09:00`);
    const columns = [];
    for (let k = 0; k < COLUMN_COUNT; k += 1) {
      const daysAgo = baseDaysAgo + 7 * k;
      const p = kstParts(new Date(todayMs - daysAgo * 86400000));
      const weeksAgo = (daysAgo + state.dow - now.dow) / 7;
      columns.push({
        daysAgo,
        weeksAgo,
        iso: isoFromParts(p),
        label: `${p.month}.${p.day}.(${DOW[state.dow]})`,
        tag: daysAgo === 0 ? '오늘' : (weeksAgo === 0 ? '이번 주' : `${weeksAgo}주 전`),
        isToday: daysAgo === 0,
      });
    }
    return columns;
  }

  function loadStore() {
    try {
      return JSON.parse(localStorage.getItem(STORAGE_KEY) || '{}') || {};
    } catch {
      return {};
    }
  }

  function saveStore(store) {
    try {
      localStorage.setItem(STORAGE_KEY, JSON.stringify(store));
    } catch {
      /* quota */
    }
  }

  function storeKey(stationId, routeId) {
    return `${stationId}:${routeId}`;
  }

  // 이 정류장의 수집 시간대. role 이 없으면 정류장 ID 로 알아본다(모르면 null).
  function collectionWindow(stationId, role) {
    const resolved = role === 'home' || role === 'work'
      ? role
      : (STATION_ROLE_BY_ID[String(stationId || '')] || null);
    const win = resolved ? COLLECTION_ROLES[resolved] : null;
    if (!win) return { role: null, hours: [], label: '' };
    const hours = [];
    for (let h = win.startHour; h < win.endHour; h += 1) hours.push(h);
    return { role: resolved, hours, label: win.label };
  }

  // 수집 시간대가 정해지지 않은 정류장은 실제 기록이 있는 시간만 보여 준다.
  function observedHours(stationId, routeId) {
    if (!stationId || !routeId) return [];
    const list = loadStore()[storeKey(stationId, routeId)] || [];
    const cutoff = Date.now() - 28 * 86400000;
    const hours = new Set();
    for (const item of list) {
      const t = Number(item?.t);
      if (!Number.isFinite(t) || t < cutoff) continue;
      hours.add(kstParts(new Date(t)).hour);
    }
    return [...hours].sort((a, b) => a - b);
  }

  // 시간 버튼으로 보여 줄 시간 목록(수집 시간대 기준).
  function visibleHours() {
    const win = collectionWindow(state.stationId, state.role);
    const hours = win.hours.length ? win.hours : observedHours(state.stationId, state.routeId);
    return { ...win, hours };
  }

  // 좌석 표시용 숫자. 값이 없으면 null 로 두어야 Number(null) === 0 이 "0석"으로 보이지 않는다.
  function seatNumber(value) {
    if (value == null || value === '') return null;
    const n = Number(value);
    return Number.isFinite(n) ? n : null;
  }

  function seatFields(item) {
    return {
      arrive: seatNumber(item?.arriveSeats ?? item?.seats),
      depart: seatNumber(item?.departSeats),
    };
  }

  // 시간 셀의 좌석 표시: 도착→출발, 도착만, 출발만.
  function seatLabel(t) {
    const arrive = seatNumber(t?.arrive);
    const depart = seatNumber(t?.depart);
    if (arrive != null && depart != null) return `${arrive}→${depart}석`;
    if (arrive != null) return `${arrive}석`;
    if (depart != null) return `${depart}석`;
    return '';
  }

  // 같은 버스로 보는 시간 폭.
  // - 차량 번호가 있으면 20분 안의 같은 차량 = 같은 버스(같은 차량이 회차를 돌아 다시 오는 40분보다 짧게).
  // - 차량 번호가 없는 기록(서버에서 받은 값)과 견줄 때만 3분 안이면 같은 버스로 본다.
  const SAME_BUS_MS = 20 * 60 * 1000;
  const MOVE_WINDOW_MS = 3 * 60 * 1000;

  // 관측한 버스가 목록의 몇 번째 칸인지 찾는다. 차량 번호가 다르면 배차가 짧아도 다른 버스다.
  function findBusIndex(list, item) {
    if (item.plate) {
      const byPlate = list.findIndex(
        (x) => x.plate && x.plate === item.plate && Math.abs(x.t - item.t) < SAME_BUS_MS
      );
      if (byPlate >= 0) return byPlate;
    }
    return list.findIndex(
      (x) => Math.abs(x.t - item.t) < MOVE_WINDOW_MS && (!item.plate || !x.plate || x.plate === item.plate)
    );
  }

  // 한 정류장·노선의 도착 관측을 저장한다.
  // - 같은 버스를 더 가까운 시점에 다시 보면 새 줄을 만들지 않고 그 버스의 시각·잔여석을 최신값으로 고친다.
  //   (예전에는 3분 안이면 무조건 건너뛰어서, 05:59 로 찍힌 예상 시각이 실제 06:01 도착 뒤에도 그대로 남았다)
  // - 차량 번호가 다르면 다른 버스로 따로 남긴다(예전에는 앞차 기록을 뒷차 예상 시각이 덮어썼다).
  function recordArrivals(stationId, arrivals) {
    if (!stationId || !Array.isArray(arrivals) || !arrivals.length) return;
    const now = Date.now();
    const store = loadStore();
    const cutoff = now - 80 * 86400000;
    let touched = false;
    for (const a of arrivals) {
      if (!a?.routeId || a.flag === 'STOP') continue;
      const observed = [
        { eta: a.etaSec1, seats: a.remainSeat1, plate: a.plateNo1 },
        { eta: a.etaSec2, seats: a.remainSeat2, plate: a.plateNo2 },
      ];
      for (const o of observed) {
        // eta 가 없는 칸(null)은 "도착 정보 없음"이다. Number(null) === 0 으로 새지 않게 먼저 거른다.
        if (o.eta == null) continue;
        const sec = Number(o.eta);
        if (!Number.isFinite(sec) || sec < 0 || sec > 90) continue;
        const item = {
          t: now + sec * 1000,
          seats: o.seats == null || !Number.isFinite(Number(o.seats)) ? null : Number(o.seats),
          eta: sec,
          plate: o.plate ? String(o.plate) : null,
        };
        const key = storeKey(stationId, a.routeId);
        const list = Array.isArray(store[key]) ? store[key] : [];
        const idx = findBusIndex(list, item);
        if (idx < 0) {
          list.push({ ...item, arriveSeats: item.seats, departSeats: null });
        } else {
          // 기존 { t, seats } 형식에 eta·plate 를 더한 형태로 갱신한다(옛 항목과 하위 호환).
          const prev = list[idx];
          list[idx] = {
            ...prev,
            t: item.t,
            seats: item.seats == null ? (prev.seats ?? null) : item.seats,
            arriveSeats: item.seats == null ? (prev.arriveSeats ?? null) : item.seats,
            departSeats: prev.departSeats ?? null,
            eta: item.eta,
            plate: prev.plate || item.plate,
          };
        }
        store[key] = list
          .filter((x) => x && Number.isFinite(Number(x.t)) && Number(x.t) >= cutoff)
          .sort((x, y) => x.t - y.t)
          .slice(-400);
        touched = true;
      }
    }
    if (touched) saveStore(store);
  }

  // 한 시간(예: 5시 = 05:00~05:59)의 도착 기록.
  // 시간 버튼이 수집 시간대의 시간(집 5·6시, 회사 16·17시)이라 한 시간씩 나눠야 같은 기록이 두 버튼에 겹치지 않는다.
  function observedTimes(stationId, routeId, isoDate, hour) {
    const list = loadStore()[storeKey(stationId, routeId)] || [];
    const start = Date.parse(`${isoDate}T${String(hour).padStart(2, '0')}:00:00+09:00`);
    const end = start + 60 * 60 * 1000;
    return list
      .filter((item) => item.t >= start && item.t < end)
      .map((item) => {
        const p = kstParts(new Date(item.t));
        const hhmm = `${String(p.hour).padStart(2, '0')}:${String(p.minute).padStart(2, '0')}`;
        const { arrive, depart } = seatFields(item);
        return { hhmm, min: p.hour * 60 + p.minute, last: false, predicted: false, arrive, depart };
      })
      .sort((a, b) => a.min - b.min);
  }

  async function pullServerHistory(stationId, routeId) {
    if (!stationId || !routeId) return;
    try {
      const r = await fetch(
        `/api/history?stationId=${encodeURIComponent(stationId)}&routeId=${encodeURIComponent(routeId)}`
      );
      if (!r.ok) return;
      const data = await r.json();
      const details = data?.seatDetails && typeof data.seatDetails === 'object' ? data.seatDetails : {};
      const store = loadStore();
      const key = storeKey(stationId, routeId);
      const list = Array.isArray(store[key]) ? store[key] : [];
      const cutoff = Date.now() - 80 * 86400000;
      const num = (v) => (v != null && Number.isFinite(Number(v)) ? Number(v) : null);
      for (const raw of data.arrivals || []) {
        const t = Number(raw);
        if (!Number.isFinite(t) || t < cutoff) continue;
        // 서버의 좌석 정보(도착 전·출발 후)를 같은 시각의 기록에 붙인다.
        const detail = details[String(t)] || details[t] || null;
        const arrive = num(detail?.arrive);
        const depart = num(detail?.depart);
        const idx = list.findIndex((item) => Math.abs(Number(item.t) - t) < 2 * 60 * 1000);
        if (idx >= 0) {
          if (arrive == null && depart == null) continue;
          list[idx] = {
            ...list[idx],
            arriveSeats: arrive == null ? (list[idx].arriveSeats ?? null) : arrive,
            departSeats: depart == null ? (list[idx].departSeats ?? null) : depart,
          };
          continue;
        }
        list.push({ t, seats: null, arriveSeats: arrive, departSeats: depart });
      }
      store[key] = list.sort((a, b) => a.t - b.t).slice(-400);
      saveStore(store);
    } catch {
      /* offline / not deployed */
    }
  }

  function injectStyle() {
    if ($('#past-tt-style')) return;
    const style = document.createElement('style');
    style.id = 'past-tt-style';
    style.textContent = `
      .popup-timetable-btn {
        display: block;
        width: 100%;
        margin-top: 10px;
        border: 1px solid rgba(255,255,255,0.12);
        border-radius: 8px;
        background: rgba(90, 140, 255, 0.16);
        color: #d7e4ff;
        padding: 7px 8px;
        font: inherit;
        font-size: 12px;
        font-weight: 600;
        cursor: pointer;
      }
      .popup-timetable-btn:hover { background: rgba(90, 140, 255, 0.28); }
      #past-tt {
        position: fixed;
        inset: 0;
        z-index: 80;
        display: none;
        background: #14171c;
        color: #f2f4f7;
        font-family: "IBM Plex Sans KR", sans-serif;
        padding-top: env(safe-area-inset-top);
        overflow-x: hidden;
      }
      #past-tt.open { display: flex; flex-direction: column; }
      #past-tt .tt-body {
        flex: 1;
        display: flex;
        flex-direction: column;
        min-height: 0;
        overflow: hidden;
      }
      #past-tt .tt-top {
        display: grid;
        grid-template-columns: 44px 1fr 44px;
        align-items: center;
        padding: 10px 8px 6px;
        border-bottom: 1px solid rgba(255,255,255,0.06);
      }
      #past-tt .tt-top h2 {
        margin: 0;
        text-align: center;
        font-size: 16px;
        font-weight: 600;
      }
      #past-tt .tt-back, #past-tt .tt-spacer {
        width: 40px; height: 40px;
        border: 0; background: transparent; color: #f2f4f7;
        font-size: 22px; cursor: pointer;
      }
      #past-tt .tt-station {
        text-align: center;
        padding: 18px 20px 8px;
      }
      #past-tt .tt-station strong {
        display: block;
        font-size: 17px;
        font-weight: 700;
        letter-spacing: -0.02em;
      }
      #past-tt .tt-station span {
        display: block;
        margin-top: 6px;
        color: #8b93a0;
        font-size: 12px;
      }
      #past-tt .tt-route {
        margin: 10px 18px 4px;
        position: relative;
      }
      #past-tt .tt-route-face {
        display: flex;
        align-items: center;
        gap: 8px;
        width: 100%;
        border: 1px solid rgba(255,255,255,0.1);
        border-radius: 12px;
        background: #1c2027;
        color: #f2f4f7;
        padding: 12px 40px 12px 12px;
        font-size: 16px;
        font-weight: 700;
        pointer-events: none;
      }
      #past-tt .tt-route select {
        position: absolute;
        inset: 0;
        width: 100%;
        opacity: 0;
        cursor: pointer;
        font-size: 16px;
      }
      #past-tt .tt-route::after {
        content: "▾";
        position: absolute;
        right: 14px; top: 50%;
        transform: translateY(-50%);
        color: #8b93a0;
        pointer-events: none;
      }
      #past-tt .tt-type {
        display: inline-block;
        padding: 2px 6px;
        border-radius: 4px;
        background: #e24b4b;
        color: #fff;
        font-size: 11px;
        font-weight: 700;
      }
      #past-tt .tt-dows {
        display: grid;
        grid-template-columns: repeat(7, minmax(0, 1fr));
        margin: 12px 4px 0;
        border-bottom: 1px solid rgba(255,255,255,0.08);
      }
      #past-tt .tt-dows button {
        border: 0; background: transparent; color: #8b93a0;
        padding: 10px 0 12px; font: inherit; font-size: 13px; cursor: pointer;
        position: relative;
      }
      #past-tt .tt-dows button.on { color: #f2f4f7; font-weight: 600; }
      #past-tt .tt-dows button.on::after {
        content: "";
        position: absolute; left: 22%; right: 22%; bottom: 0;
        height: 2px; background: #f2f4f7;
      }
      #past-tt .tt-hours {
        display: flex;
        gap: 8px;
        overflow-x: auto;
        padding: 14px 16px 8px;
        -webkit-overflow-scrolling: touch;
        scrollbar-width: none;
      }
      #past-tt .tt-hours::-webkit-scrollbar { display: none; }
      #past-tt .tt-hours button {
        flex: none;
        min-width: 58px;
        border: 1px solid rgba(255,255,255,0.14);
        border-radius: 999px;
        background: transparent;
        color: #d7dde5;
        padding: 8px 12px;
        font: inherit;
        font-size: 13px;
        cursor: pointer;
      }
      #past-tt .tt-hours button.on {
        background: #2f6dff;
        border-color: #2f6dff;
        color: #fff;
        font-weight: 700;
      }
      #past-tt .tt-note {
        margin: 8px 18px 16px;
        color: #8b93a0;
        font-size: 11px;
        line-height: 1.45;
        flex: none;
      }
      #past-tt .tt-grid {
        flex: 1;
        display: grid;
        grid-template-columns: repeat(4, minmax(0, 1fr));
        min-height: 0;
        overflow: auto;
        scrollbar-width: none;
      }
      #past-tt .tt-grid::-webkit-scrollbar { display: none; }
      #past-tt .tt-col {
        border-left: 1px solid rgba(255,255,255,0.06);
        min-width: 0;
      }
      #past-tt .tt-col:first-child { border-left: 0; }
      #past-tt .tt-col.today {
        background: rgba(47, 109, 255, 0.07);
      }
      #past-tt .tt-col-h {
        text-align: center;
        padding: 11px 3px 9px;
        border-bottom: 1px solid rgba(255,255,255,0.06);
      }
      #past-tt .tt-col-h b {
        display: block;
        font-size: 12.5px;
        font-weight: 600;
        white-space: nowrap;
        letter-spacing: -0.01em;
      }
      #past-tt .tt-col-h i {
        display: block;
        margin-top: 3px;
        font-style: normal;
        color: #8b93a0;
        font-size: 10.5px;
        white-space: nowrap;
        letter-spacing: -0.02em;
      }
      #past-tt .tt-col-h.today b { color: #6ea8ff; font-weight: 700; }
      #past-tt .tt-col-h.today i { color: #8fb6ff; }
      #past-tt .tt-time {
        display: flex;
        flex-direction: column;
        align-items: center;
        justify-content: center;
        gap: 1px;
        min-height: 46px;
        padding: 3px 1px;
        font-size: 15px;
        line-height: 1.15;
        font-variant-numeric: tabular-nums;
        white-space: nowrap;
        color: #cfd6df;
      }
      #past-tt .tt-time .tt-hm {
        display: inline-flex;
        align-items: center;
        gap: 3px;
      }
      #past-tt .tt-time .tt-seats {
        display: block;
        font-size: 10px;
        line-height: 1.1;
        color: #9aa3af;
        letter-spacing: -0.02em;
      }
      #past-tt .tt-time.on .tt-seats { color: #8fb6ff; }
      #past-tt .tt-time.empty {
        color: #5f6672;
        font-size: 11px;
        letter-spacing: -0.03em;
      }
      #past-tt .tt-col.today .tt-time { font-weight: 500; }
      @media (max-width: 380px) {
        #past-tt .tt-col-h b { font-size: 11.5px; }
        #past-tt .tt-col-h i { font-size: 9.5px; }
        #past-tt .tt-time { font-size: 13.5px; min-height: 44px; }
        #past-tt .tt-time .tt-seats { font-size: 9.5px; }
      }
      #past-tt .tt-time.predicted { color: #9aa3af; }
      #past-tt .tt-time.on {
        background: #163a7a;
        color: #6ea8ff;
        font-weight: 700;
      }
      #past-tt .tt-time .mak {
        width: 16px; height: 16px;
        border-radius: 999px;
        background: #2f6dff;
        color: #fff;
        font-size: 10px;
        font-weight: 700;
        display: inline-flex;
        align-items: center;
        justify-content: center;
      }
      #past-tt .tt-empty, #past-tt .tt-status {
        padding: 28px 20px;
        text-align: center;
        color: #8b93a0;
        font-size: 13px;
      }
    `;
    document.head.appendChild(style);
  }

  function ensureRoot() {
    injectStyle();
    let el = $('#past-tt');
    if (el) return el;
    el = document.createElement('div');
    el.id = 'past-tt';
    el.innerHTML = `
      <div class="tt-top">
        <button type="button" class="tt-back" aria-label="닫기">‹</button>
        <h2>과거 시간표</h2>
        <span class="tt-spacer"></span>
      </div>
      <div class="tt-body"></div>
    `;
    document.body.appendChild(el);
    $('.tt-back', el).addEventListener('click', close);
    el.addEventListener('click', (e) => {
      const dowBtn = e.target.closest('[data-dow]');
      if (dowBtn) {
        state.dow = Number(dowBtn.getAttribute('data-dow'));
        state.highlighted = null;
        pickDefaultHour();
        render();
        return;
      }
      const hourBtn = e.target.closest('[data-hour]');
      if (hourBtn) {
        state.hour = Number(hourBtn.getAttribute('data-hour'));
        state.highlighted = null;
        render();
        return;
      }
      const timeEl = e.target.closest('[data-hhmm]');
      if (timeEl) {
        state.highlighted = timeEl.getAttribute('data-hhmm');
        render();
      }
    });
    el.addEventListener('change', (e) => {
      if (e.target.id === 'ttRouteSelect') {
        state.routeId = e.target.value;
        load().catch(console.warn);
      }
    });
    document.addEventListener('keydown', (e) => {
      if (e.key === 'Escape' && state.open) close();
    });
    return el;
  }

  function pickDefaultHour() {
    const hours = visibleHours().hours;
    if (!hours.length) {
      state.hour = kstParts().hour;
      return;
    }
    if (hours.includes(state.hour)) return;
    const nowH = kstParts().hour;
    state.hour = hours.includes(nowH)
      ? nowH
      : hours.reduce((best, h) => (Math.abs(h - nowH) < Math.abs(best - nowH) ? h : best), hours[0]);
  }

  function close() {
    state.open = false;
    $('#past-tt')?.classList.remove('open');
    document.body.style.overflow = '';
  }

  function render() {
    const root = ensureRoot();
    const body = $('.tt-body', root);
    const p = state.payload;
    const stationName = p?.station?.name || state.stationName || '정류장';
    const mobileNo = p?.station?.mobileNo || '';
    const direction = p?.station?.direction ? `${p.station.direction} 방면` : '';
    const metaBits = [mobileNo, direction].filter(Boolean).join(' · ');
    const routes = p?.routes || [];
    const selected = p?.selectedRoute || routes.find((r) => r.routeId === state.routeId);

    if (state.loading) {
      body.innerHTML = `<div class="tt-station"><strong>${escapeHtml(stationName)}</strong></div>
        <div class="tt-status">시간표를 불러오는 중…</div>`;
      root.classList.add('open');
      document.body.style.overflow = 'hidden';
      return;
    }
    if (state.error && !p) {
      body.innerHTML = `<div class="tt-station"><strong>${escapeHtml(stationName)}</strong></div>
        <div class="tt-status">${escapeHtml(state.error)}</div>`;
      root.classList.add('open');
      document.body.style.overflow = 'hidden';
      return;
    }

    const day = p?.byDay?.[state.dow] || { times: [], hours: [] };
    // 수집 시간대(집 5·6시, 회사 16·17시)만 시간 버튼으로 보여 준다.
    const view = visibleHours();
    const hours = view.hours;

    // 관측 기록이 없는 날은 예상 시간표를 채우지 않는다(버스가 온 것처럼 오해하지 않게).
    const columns = buildColumns().map((col) => {
      const observed = observedTimes(state.stationId, state.routeId, col.iso, state.hour);
      return { ...col, times: observed, observed: observed.length > 0 };
    });

    const rowCount = Math.max(1, ...columns.map((c) => c.times.length));
    if (state.highlighted == null && columns[0].times.length) {
      state.highlighted = columns[0].times[0].hhmm;
    }

    const routeOptions = routes.map((r) => {
      const label = `${r.typeShort || ''} ${r.routeName}`.trim();
      const sel = r.routeId === (p.selectedRouteId || state.routeId) ? 'selected' : '';
      return `<option value="${escapeHtml(r.routeId)}" ${sel}>${escapeHtml(label)}</option>`;
    }).join('');

    const type = selected?.typeShort || '버스';
    const routeName = selected?.routeName || '';

    const noteBits = [
      view.label
        ? `💡 수집 시간대: ${view.label}`
        : '💡 이 정류장은 정해진 수집 시간대가 없어 실제 기록이 있는 시간만 보여 줍니다.',
      '예상 시간표 없이 실제 도착 기록만 표시합니다.',
    ];
    const noteHtml = noteBits.map((s) => escapeHtml(s)).join(' ')
      + (day.error ? ` ${escapeHtml(day.error)}` : '');

    body.innerHTML = `
      <div class="tt-station">
        <strong>${escapeHtml(stationName)}</strong>
        <span>${escapeHtml(metaBits)}</span>
      </div>
      <div class="tt-route">
        <div class="tt-route-face"><span class="tt-type">${escapeHtml(type)}</span>${escapeHtml(routeName)}</div>
        <select id="ttRouteSelect" aria-label="노선 선택">${routeOptions}</select>
      </div>
      <div class="tt-dows">
        ${[1, 2, 3, 4, 5, 6, 0].map((d) => (
          `<button type="button" data-dow="${d}" class="${d === state.dow ? 'on' : ''}">${DOW[d]}</button>`
        )).join('')}
      </div>
      <div class="tt-hours">
        ${hours.length
          ? hours.map((h) => `<button type="button" data-hour="${h}" class="${h === state.hour ? 'on' : ''}">${h}시</button>`).join('')
          : '<div class="tt-status">수집 시간대가 없어 표시할 시간이 없습니다.</div>'}
      </div>
      <div class="tt-grid">
        ${columns.map((col) => `
          <div class="tt-col ${col.isToday ? 'today' : ''}">
            <div class="tt-col-h ${col.isToday ? 'today' : ''}"><b>${escapeHtml(col.tag)}</b><i>${escapeHtml(col.label)}</i></div>
            ${col.times.length
              ? Array.from({ length: rowCount }, (_, i) => {
                const t = col.times[i];
                if (!t) return `<div class="tt-time">&nbsp;</div>`;
                const on = t.hhmm === state.highlighted ? 'on' : '';
                const pred = t.predicted && !col.observed ? 'predicted' : '';
                const mak = t.last ? '<span class="mak">막</span>' : '';
                const seats = seatLabel(t);
                const seatHtml = seats ? `<span class="tt-seats">${escapeHtml(seats)}</span>` : '';
                return `<div class="tt-time ${on} ${pred}" data-hhmm="${escapeHtml(t.hhmm)}"><span class="tt-hm">${escapeHtml(t.hhmm)}${mak}</span>${seatHtml}</div>`;
              }).join('')
              : `<div class="tt-time empty">기록 없음</div>${Array.from({ length: rowCount - 1 }, () => '<div class="tt-time">&nbsp;</div>').join('')}`}
          </div>
        `).join('')}
      </div>
      <p class="tt-note">${noteHtml}</p>
    `;

    root.classList.add('open');
    document.body.style.overflow = 'hidden';
    const hoursRow = root.querySelector('.tt-hours');
    const onHour = hoursRow?.querySelector('button.on');
    if (hoursRow && onHour) {
      hoursRow.scrollLeft = Math.max(0, onHour.offsetLeft - (hoursRow.clientWidth / 2) + (onHour.offsetWidth / 2));
    }
  }

  async function load() {
    state.loading = true;
    state.error = null;
    render();
    const qs = new URLSearchParams({
      stationId: state.stationId,
      routeId: state.routeId || '',
      preferRouteIds: state.preferRouteIds.join(','),
    });
    const r = await fetch(`/api/timetable?${qs.toString()}`);
    const data = await r.json();
    state.loading = false;
    if (data.error && !data.byDay) {
      state.error = data.error;
      state.payload = null;
      render();
      return;
    }
    state.payload = data;
    state.routeId = data.selectedRouteId || state.routeId;
    await pullServerHistory(state.stationId, state.routeId);
    const now = kstParts();
    state.dow = now.dow;
    state.hour = now.hour;
    pickDefaultHour();
    state.highlighted = null;
    render();
  }

  async function open(opts = {}) {
    ensureRoot();
    state.open = true;
    state.stationId = String(opts.stationId || '');
    state.stationName = opts.stationName || '정류장';
    state.role = opts.role === 'home' || opts.role === 'work' ? opts.role : '';
    state.routeId = opts.routeId ? String(opts.routeId) : '';
    state.preferRouteIds = Array.isArray(opts.preferRouteIds)
      ? opts.preferRouteIds.map(String)
      : String(opts.preferRouteIds || '').split(',').map((s) => s.trim()).filter(Boolean);
    state.payload = null;
    await load();
  }

  document.addEventListener('click', (e) => {
    const btn = e.target.closest('[data-open-timetable]');
    if (!btn) return;
    e.preventDefault();
    e.stopPropagation();
    open({
      stationId: btn.getAttribute('data-station-id'),
      stationName: btn.getAttribute('data-station-name'),
      role: btn.getAttribute('data-station-role'),
      routeId: btn.getAttribute('data-route-id'),
      preferRouteIds: btn.getAttribute('data-prefer-route-ids'),
    }).catch(console.warn);
  });

  // 테스트에서 실제 배포 코드의 규칙을 그대로 확인할 수 있도록 같이 내보낸다.
  window.PastTimetable = { open, close, recordArrivals, collectionWindow, seatLabel, seatFields };
})();
