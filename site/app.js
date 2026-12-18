/* BTC 信号监测器：实时数据 + 每日快照，规则评分 */
(() => {
  const $ = (id) => document.getElementById(id);
  const fmtUsd = (v, d = 0) => '$' + Number(v).toLocaleString('en-US', { maximumFractionDigits: d, minimumFractionDigits: d });
  const fmtM = (v) => (v >= 0 ? '+' : '−') + '$' + Math.abs(v).toLocaleString('en-US', { maximumFractionDigits: 1, minimumFractionDigits: 1 }) + 'm';
  const pct = (v, d = 2) => (v >= 0 ? '▲ ' : '▼ ') + Math.abs(v).toFixed(d) + '%';
  const md = (iso) => { const [, m, d] = iso.split('-'); return `${+m}/${+d}`; };
  const daysAgo = (iso) => Math.floor((Date.now() - new Date(iso + 'T00:00:00Z').getTime()) / 864e5);
  const FNG_CN = { 'Extreme Fear': '极度恐惧', 'Fear': '恐惧', 'Neutral': '中性', 'Greed': '贪婪', 'Extreme Greed': '极度贪婪' };

  const withTimeout = (p, ms = 15000) => Promise.race([p, new Promise((_, r) => setTimeout(() => r(new Error('timeout')), ms))]);
  const getJSON = (url) => withTimeout(fetch(url, { cache: 'no-store' }).then((r) => { if (!r.ok) throw new Error(r.status); return r.json(); }));

  const state = { snap: null, live: {}, charts: {} };

  async function loadSnapshot() {
    state.snap = await getJSON('./data.json?t=' + Date.now());
  }

  async function loadLive(priceOnly = false) {
    const jobs = {
      price: getJSON('https://api.coingecko.com/api/v3/simple/price?ids=bitcoin&vs_currencies=usd&include_24hr_change=true&include_last_updated_at=true')
        .then((d) => ({ price: d.bitcoin.usd, chg24: d.bitcoin.usd_24h_change, ts: d.bitcoin.last_updated_at * 1000 })),
    };
    if (!priceOnly) {
      jobs.series = getJSON('https://api.coingecko.com/api/v3/coins/bitcoin/market_chart?vs_currency=usd&days=90&interval=daily')
        .then((d) => d.prices.map(([t, p]) => [new Date(t).toISOString().slice(0, 10), p]));
      jobs.fng = getJSON('https://api.alternative.me/fng/?limit=60')
        .then((d) => d.data.map((x) => ({ v: +x.value, cls: x.value_classification, date: new Date(x.timestamp * 1000).toISOString().slice(0, 10) })).reverse());
      jobs.mvrv = getJSON('https://community-api.coinmetrics.io/v4/timeseries/asset-metrics?assets=btc&metrics=CapMrktCurUSD,CapMVRVCur,PriceUSD&frequency=1d&page_size=1&paging_from=end')
        .then((d) => {
          const r = d.data[d.data.length - 1]; const sd = state.snap?.auto?.mvrv_sd?.[0];
          if (!sd) throw new Error('no sd');
          const mc = +r.CapMrktCurUSD, mv = +r.CapMVRVCur;
          return { date: r.time.slice(0, 10), z: (mc - mc / mv) / sd, mvrv: mv, realized: +r.PriceUSD / mv };
        });
    }
    const keys = Object.keys(jobs);
    const res = await Promise.allSettled(keys.map((k) => jobs[k]));
    let ok = 0;
    res.forEach((r, i) => { if (r.status === 'fulfilled') { state.live[keys[i]] = r.value; ok++; } });
    return { ok, total: keys.length };
  }

  // ---------- 数据合成（实时优先，快照兜底） ----------
  function resolve() {
    const s = state.snap || {}; const a = s.auto || {}; const m = s.derived || {}; const L = state.live;
    const mvHist = a.mvrvz || [];
    const lastMv = mvHist[mvHist.length - 1];
    const series = L.series || (a.price90 || []);
    const price = L.price ? { v: L.price.price, chg24: L.price.chg24, live: true, ts: L.price.ts }
      : (a.spot ? { v: a.spot.price, chg24: a.spot.chg24, live: false, ts: Date.parse(a.fetched_at) } : null);
    let chg7 = null;
    if (price && series.length > 8) chg7 = (price.v / series[series.length - 8][1] - 1) * 100;

    const fngArr = L.fng || a.fng || [];
    const fng = fngArr.length ? { ...fngArr[fngArr.length - 1], prev: fngArr[fngArr.length - 2], live: !!L.fng } : null;

    let mvrv = null;
    if (L.mvrv && (!lastMv || L.mvrv.date >= lastMv[0])) mvrv = { ...L.mvrv, live: true };
    else if (lastMv) mvrv = { date: lastMv[0], z: lastMv[1], mvrv: lastMv[2], realized: lastMv[4], live: false };
    const mvPrev30 = mvHist.length > 30 ? mvHist[mvHist.length - 31][1] : null;

    const sd = a.sopr || a.sopr_delayed || []; const sdl = sd[sd.length - 1];
    const sopr = sdl ? { v: sdl[1], date: sdl[0], note: '' } : null;
    const soprBelow = sd.length ? (() => { let n = 0; for (let i = sd.length - 1; i >= 0 && sd[i][1] < 1; i--) n++; return n; })() : null;

    const flows = (a.etf?.flows || []).slice().sort((x, y) => x.date.localeCompare(y.date));
    const last5 = flows.slice(-5); const sum5 = last5.reduce((t, x) => t + x.musd, 0);
    const st = m.etf_stats || {}; const mon = new Date().getUTCMonth() + 1;
    const etf = flows.length ? { flows, last: flows[flows.length - 1], sum5, n5: last5.length, mtd: st.mtd,
      note: `${mon} 月累计 ${fmtM(st.mtd || 0)}` + (st.streak >= 2 ? `；已连续 ${st.streak} 个交易日${st.streak_in ? '净流入' : '净流出'}` : '') + '。' } : null;

    const ser = (k) => a[k] || [];
    const up = ser('fed_upper'), lo = ser('fed_lower'), tips = ser('tips10'), dgs = ser('dgs10');
    let lastChange = null;
    for (let i = up.length - 1; i > 0; i--) if (up[i][1] !== up[i - 1][1]) { lastChange = { date: up[i][0], dir: up[i][1] > up[i - 1][1] ? '加息' : '降息', bp: Math.round(Math.abs(up[i][1] - up[i - 1][1]) * 100) }; break; }
    const tipsL = tips[tips.length - 1], tips30 = tips.length > 22 ? tips[tips.length - 22] : null;
    return { s, a, m, price, chg7, series, fng, fngArr, mvrv, mvPrev30, mvHist, sopr, soprBelow, etf,
      fed: up.length ? { up: up[up.length - 1][1], lo: lo[lo.length - 1]?.[1], lastChange } : null,
      tips: tipsL ? { v: tipsL[1], date: tipsL[0], d30: tips30 ? tipsL[1] - tips30[1] : null } : null,
      dgs: dgs.length ? { v: dgs[dgs.length - 1][1], date: dgs[dgs.length - 1][0] } : null };
  }

  // ---------- 规则评分 ----------
  function score(R) {
    const d = {};
    const z = R.mvrv?.z; d.mvrv = z == null ? null : z < 0 ? 25 : z < 0.5 ? 18 : z < 1 ? 12 : z < 2 ? 5 : 0;
    const so = R.sopr?.v; d.sopr = so == null ? null : so < 0.98 ? 25 : so < 1 ? 18 : so < 1.02 ? 8 : 0;
    const f = R.fng?.v; d.fng = f == null ? null : f <= 20 ? 25 : f <= 30 ? 18 : f <= 45 ? 10 : f <= 55 ? 5 : 0;
    const e = R.etf?.sum5; d.etf = e == null ? null : e > 1000 ? 25 : e > 0 ? 15 : e > -500 ? 5 : 0;
    const vals = Object.values(d).filter((v) => v != null);
    const total = vals.length ? Math.round(vals.reduce((t, v) => t + v, 0) / (vals.length * 25) * 100) : null;
    return { d, total };
  }

  const cls = (pts) => pts == null ? '' : pts >= 18 ? 'ok' : pts >= 8 ? 'warn' : 'bad';
  const setTag = (id, kind, txt) => { const el = $(id); el.className = 'tag ' + kind; el.textContent = txt; };
  const freshTag = (id, date, live) => {
    if (live) return setTag(id, 'live', '实时');
    const n = date ? daysAgo(date) : 99;
    setTag(id, n > 3 ? 'stale' : 'daily', n <= 0 ? '今日' : n === 1 ? '昨日' : `${n} 天前`);
  };

  function levelsContext(R) {
    const lv = R.m.levels; if (!lv || !R.price) return null;
    if (!lv.supports.length && !lv.resistances.length) return null;
    const p = R.price.v;
    const all = [...lv.supports.map((x) => ({ ...x, t: 'S' })), ...lv.resistances.map((x) => ({ ...x, t: 'R' }))];
    const below = all.filter((x) => x.p <= p).sort((a, b) => b.p - a.p);
    const above = all.filter((x) => x.p > p).sort((a, b) => a.p - b.p);
    const sup = below[0], res = above[0];
    const near = sup && (p - sup.p) / p < 0.015;
    const lowest = Math.min(...all.map((x) => x.p));
    let status, c;
    if (p < lowest) { status = '跌破全部关注支撑'; c = 'bad'; }
    else if (near) { status = '测试关键支撑'; c = 'warn'; }
    else if (!res) { status = '突破全部关注阻力'; c = 'ok'; }
    else { status = '区间内运行'; c = 'warn'; }
    return { sup, res, status, c, next: below[1] };
  }

  // ---------- 渲染 ----------
  function render() {
    const R = resolve(); const S = score(R);
    const flash = (el, txt) => { if (el.textContent !== txt) { el.textContent = txt; el.classList.add('flash'); setTimeout(() => el.classList.remove('flash'), 600); } };
    document.querySelectorAll('.skeleton').forEach((e) => e.classList.remove('skeleton'));

    // KPI：价格
    if (R.price) {
      flash($('kPrice'), fmtUsd(R.price.v));
      const sub = [`${pct(R.price.chg24)} / 24h`]; if (R.chg7 != null) sub.push(`${pct(R.chg7)} / 7 日`);
      $('kPriceSub').textContent = sub.join('；'); $('kPriceSub').className = 'small ' + (R.price.chg24 >= 0 ? 'ok' : 'bad');
      R.price.live ? setTag('tagPrice', 'live', '实时') : setTag('tagPrice', 'stale', '快照');
    }
    // MVRV
    if (R.mvrv) {
      $('kMvrv').textContent = R.mvrv.z.toFixed(2);
      const dir = R.mvPrev30 != null ? `30 日前 ${R.mvPrev30.toFixed(2)}；` : '';
      $('kMvrvSub').textContent = dir + (R.mvrv.z < 0 ? '深度低估区' : R.mvrv.z < 1 ? '中性/积累区' : R.mvrv.z < 3 ? '估值中性偏高' : '过热区');
      $('kMvrvSub').className = 'small ' + cls(S.d.mvrv);
      freshTag('tagMvrv', R.mvrv.date, false); if (R.mvrv.live) setTag('tagMvrv', 'live', '实时 ' + md(R.mvrv.date));
    }
    // SOPR
    if (R.sopr) {
      $('kSopr').textContent = R.sopr.v.toFixed(3);
      $('kSoprSub').textContent = R.sopr.v < 1 ? '低于 1，链上亏损卖出' : R.sopr.v < 1.02 ? '小幅盈利兑现' : '获利了结明显';
      $('kSoprSub').className = 'small ' + cls(S.d.sopr); freshTag('tagSopr', R.sopr.date, false);
    }
    // F&G
    if (R.fng) {
      flash($('kFng'), String(R.fng.v));
      $('kFngSub').textContent = (FNG_CN[R.fng.cls] || R.fng.cls) + (R.fng.prev ? `（前一日 ${R.fng.prev.v}）` : '');
      $('kFngSub').className = 'small ' + cls(S.d.fng);
      R.fng.live ? setTag('tagFng', 'live', '实时') : freshTag('tagFng', R.fng.date, false);
    }
    // ETF
    if (R.etf) {
      $('kEtf').textContent = R.etf.sum5 >= 0 ? '净流入' : '净流出';
      $('kEtf').className = 'value ' + (R.etf.sum5 >= 0 ? 'ok' : 'bad');
      $('kEtfSub').textContent = `${md(R.etf.last.date)}：${fmtM(R.etf.last.musd)}；近 ${R.etf.n5} 日 ${fmtM(R.etf.sum5)}`;
      $('kEtfSub').className = 'small ' + cls(S.d.etf); freshTag('tagEtf', R.etf.last.date, false);
    }

    // 评分
    if (S.total != null) {
      $('score').textContent = S.total + '%'; $('fill').style.width = S.total + '%';
      const names = { mvrv: 'MVRV', sopr: 'SOPR', fng: '情绪', etf: 'ETF 资金' };
      const strong = Object.keys(S.d).filter((k) => S.d[k] >= 18).map((k) => names[k]);
      const weak = Object.keys(S.d).filter((k) => S.d[k] != null && S.d[k] < 8).map((k) => names[k]);
      const head = S.total >= 75 ? '底部共振已确认' : S.total >= 50 ? '底部条件较强' : S.total >= 30 ? '底部条件部分满足、等待确认' : '不具备底部共振';
      const headX = head + (S.total >= 50 && S.d.etf === 0 ? '（资金面未确认）' : '');
      $('verdict').innerHTML = `<b>${headX}</b>。` + (strong.length ? `支持项：${strong.join('、')}。` : '') + (weak.length ? `拖累项：${weak.join('、')}。` : '');
      $('dims').innerHTML = Object.keys(names).map((k) => `<div class="dim"><span class="small">${names[k]}</span><b class="${cls(S.d[k])}">${S.d[k] ?? '—'} / 25</b></div>`).join('');
    }

    // 信号拆解
    const lc = levelsContext(R);
    const rows = [];
    if (R.mvrv) rows.push(['MVRV Z-Score', cls(S.d.mvrv), `${R.mvrv.z.toFixed(2)}（${md(R.mvrv.date)}）`,
      `MVRV 比率 ${R.mvrv.mvrv.toFixed(2)}，实现价格约 ${fmtUsd(R.mvrv.realized)}；` + (R.mvrv.z < 0 ? '处于历史深度底部区间。' : R.mvrv.z < 1 ? '偏积累区，但未到 &lt;0 的深度底部。' : '估值并不便宜，不支持底部判断。')]);
    if (R.sopr) rows.push(['SOPR', cls(S.d.sopr), `${R.sopr.v.toFixed(4)}（${md(R.sopr.date)}）`,
      (R.sopr.note ? R.sopr.note + '；' : '') + (R.sopr.v < 1 ? '亏损兑现是底部形成过程中常见的筹码出清信号。' : '链上整体在盈利兑现，与割肉底部不符。') + (R.soprBelow ? `（延迟数据显示已连续 ${R.soprBelow} 日 &lt; 1）` : '')]);
    if (R.fng) rows.push(['情绪', cls(S.d.fng), `${R.fng.v}，${FNG_CN[R.fng.cls] || R.fng.cls}`,
      R.fng.v <= 20 ? '极度恐惧，逆向信号较强。' : R.fng.v <= 45 ? '恐惧区，逆向信号正在改善但尚未极端。' : R.fng.v <= 55 ? '中性，情绪不提供方向。' : '偏贪婪，追高回撤风险上升。']);
    if (R.etf) rows.push(['ETF', cls(S.d.etf), R.etf.sum5 >= 0 ? '净流入' : '净流出',
      R.etf.flows.slice(-4).map((x) => `${md(x.date)} ${fmtM(x.musd)}`).join('、') + '；' + (R.etf.note || '')]);
    if (lc) rows.push(['价格结构', lc.c, lc.status,
      (lc.sup ? `下方 ${fmtUsd(lc.sup.p)}（${lc.sup.label}）` : '') + (lc.next ? `，再下 ${fmtUsd(lc.next.p)}（${lc.next.label}）` : '') + (lc.res ? `；上方阻力 ${fmtUsd(lc.res.p)}（${lc.res.label}）` : '') + '。']);
    $('breakdown').innerHTML = rows.map((r) => `<tr><td>${r[0]}</td><td class="${r[1]}">${r[2]}</td><td>${r[3]}</td></tr>`).join('');

    // 宏观
    const mac = [];
    if (R.fed) mac.push(['联邦基金目标', `${R.fed.lo.toFixed(2)}%–${R.fed.up.toFixed(2)}%` + (R.fed.lastChange ? `；最近一次变动：${R.fed.lastChange.date} ${R.fed.lastChange.dir} ${R.fed.lastChange.bp}bp` : '')]);
    if (R.m.fed) mac.push(['最近议息', (R.m.fed.last_meeting ? `${R.m.fed.last_meeting}：${R.m.fed.decision || '—'}` : '') + (R.m.fed.next_meeting ? `；下次决议 ${R.m.fed.next_meeting}（距今 ${-daysAgo(R.m.fed.next_meeting)} 天）` : '')]);
    if (R.tips) mac.push(['实际利率', `10 年期 TIPS ${R.tips.v.toFixed(2)}%（${md(R.tips.date)}）` + (R.tips.d30 != null ? `，近一月 ${R.tips.d30 >= 0 ? '+' : ''}${(R.tips.d30 * 100).toFixed(0)}bp` : '') + (R.dgs ? `；10 年期名义 ${R.dgs.v.toFixed(2)}%` : '')]);
    let macroLbl = '—', macroC = 'warn';
    if (R.tips && R.fed) {
      const recentHike = R.fed.lastChange && R.fed.lastChange.dir === '加息' && daysAgo(R.fed.lastChange.date) < 180;
      if (R.tips.v >= 2.3 && recentHike) { macroLbl = '偏紧'; macroC = 'bad'; }
      else if (R.tips.v >= 2 || recentHike) { macroLbl = '中性偏紧'; macroC = 'warn'; }
      else if (R.tips.v >= 1) { macroLbl = '中性'; macroC = 'warn'; }
      else { macroLbl = '偏宽松'; macroC = 'ok'; }
    }
    mac.push(['宏观评分', `<span class="${macroC}">${macroLbl}</span>`]);
    if (R.m.cross_asset) mac.push(['跨资产', R.m.cross_asset]);
    const fu = R.a.funding; if (fu) mac.push(['衍生品', [fu.okx != null ? `OKX 永续资金费率 ${fu.okx >= 0 ? '+' : ''}${fu.okx.toFixed(4)}%/8h` : '', fu.deribit != null ? `Deribit ${fu.deribit >= 0 ? '+' : ''}${fu.deribit.toFixed(4)}%/8h` : ''].filter(Boolean).join('；') + '；' + ((fu.okx ?? fu.deribit) > 0.01 ? '多头杠杆偏高。' : (fu.okx ?? fu.deribit) > 0 ? '小幅为正，多头尚未完全出清。' : '转负，空头付费，杠杆多头已明显出清。')]);
    $('macro').innerHTML = mac.map((r) => `<tr><th>${r[0]}</th><td>${r[1]}</td></tr>`).join('');
    $('note').textContent = R.m.note || '—';

    $('events').innerHTML = (R.m.events || []).map((e) => `<tr><th>${md(e.date)}</th><td>${e.text}</td></tr>`).join('');

    const src = [{ name: R.a.etf?.source || 'TFTC / Farside（ETF）', url: R.a.etf?.url || 'https://www.tftc.io/' }, { name: 'OKX / Deribit（资金费率）', url: 'https://www.okx.com/trade-market/info/swap' }, { name: '美联储 FOMC 日程', url: 'https://www.federalreserve.gov/monetarypolicy/fomccalendars.htm' }, { name: 'CoinGecko（实时价格）', url: 'https://www.coingecko.com/en/coins/bitcoin' }, { name: 'Alternative.me（恐惧贪婪）', url: 'https://alternative.me/crypto/fear-and-greed-index/' }, { name: 'CoinMetrics（MVRV）', url: 'https://coinmetrics.io/community-network-data/' }, { name: 'FRED（利率）', url: 'https://fred.stlouisfed.org/series/DFII10' }, { name: 'BGeometrics（SOPR、STH/LTH 成本，免费版延迟约 7 日）', url: 'https://bitcoin-data.com/' }, { name: 'FRED（纳指、标普、美元指数）', url: 'https://fred.stlouisfed.org/series/NASDAQCOM' }];
    $('sources').innerHTML = '数据来源：' + src.map((x) => `<a href="${x.url}" target="_blank" rel="noopener">${x.name}</a>`).join('、') + '。';

    const ft = R.a.fetched_at; $('snapTime').textContent = ft ? new Date(ft).toLocaleString('zh-CN', { hour12: false }) : '—';
    if (ft && daysAgo(ft.slice(0, 10)) > 1) $('snapTime').classList.add('warn');
    if ((R.a.errors || []).length) $('snapTime').title = '部分数据源失败，沿用上一日：' + R.a.errors.join('；');
    renderCompare(R, S); renderRules(R);

    drawCharts(R);
  }


  // ---------- 与前一日 / 一周前对比（每日历史快照） ----------
  function renderCompare(R, S) {
    const h = (R.s.history || []).filter((x) => x.date < new Date().toISOString().slice(0, 10));
    const pick = (n) => { const d = new Date(Date.now() - n * 864e5).toISOString().slice(0, 10); return [...h].reverse().find((x) => x.date <= d); };
    const d1 = pick(1), d7 = pick(7), d30 = pick(30);
    const cur = { price: R.price?.v, z: R.mvrv?.z, sopr: R.sopr?.v, fng: R.fng?.v, etf5: R.etf?.sum5, score: S.total, tips: R.tips?.v, fed_up: R.fed?.up };
    const f = { price: (v) => fmtUsd(v), z: (v) => v.toFixed(2), sopr: (v) => v.toFixed(3), fng: (v) => String(v), etf5: (v) => fmtM(v), score: (v) => v + '%', tips: (v) => v.toFixed(2) + '%', fed_up: (v) => v.toFixed(2) + '%' };
    const names = { price: 'BTC 价格', z: 'MVRV Z-Score', sopr: 'SOPR', fng: 'Fear & Greed', etf5: 'ETF 近 5 日合计', score: '四维共振', tips: '10 年期 TIPS', fed_up: '联邦基金上限' };
    const cell = (o, k) => (o && o[k] != null ? f[k](o[k]) : '—');
    const delta = (o, k) => { if (!o || o[k] == null || cur[k] == null) return ''; const dv = cur[k] - o[k]; if (Math.abs(dv) < 1e-9) return ''; return ` <span class="small ${dv > 0 ? 'ok' : 'bad'}">${dv > 0 ? '▲' : '▼'}</span>`; };
    $('cmpHead').innerHTML = `<tr><th>项目</th><th>30 日前${d30 ? '（' + md(d30.date) + '）' : ''}</th><th>一周前${d7 ? '（' + md(d7.date) + '）' : ''}</th><th>前一日${d1 ? '（' + md(d1.date) + '）' : ''}</th><th>当前</th></tr>`;
    $('cmp').innerHTML = Object.keys(names).map((k) => `<tr><td>${names[k]}</td><td>${cell(d30, k)}</td><td>${cell(d7, k)}</td><td>${cell(d1, k)}${delta(d1, k)}</td><td><b>${cur[k] != null ? f[k](cur[k]) : '—'}</b>${delta(d7, k)}</td></tr>`).join('');
    const hs = (R.s.history || []).filter((x) => x.score != null);
    if (hs.length && window.Chart) upsert('cScore', { type: 'line', data: { labels: hs.map((x) => md(x.date)), datasets: [{ label: '共振', data: hs.map((x) => x.score), borderColor: C.yellow, backgroundColor: 'rgba(245,189,60,.12)', fill: true, borderWidth: 2, pointRadius: 0, stepped: true }] },
      options: baseOpts({ scales: { x: { ticks: { color: C.txt, maxTicksLimit: 6, maxRotation: 0 }, grid: { display: false } }, y: { min: 0, max: 100, ticks: { color: C.txt, callback: (v) => v + '%' }, grid: { color: 'rgba(37,55,84,.5)' } } } }) });
  }
  function renderRules(R) {
    const r = R.m.rules; if (!r) return;
    const L = { bottom: { sopr_reclaim: 'SOPR 持续 <1 后站回 1', etf_3in: 'ETF 连续 ≥3 日净流入', reclaim_res: '价格收复 200 日 EMA' },
      risk: { break_low: '跌破 30 日摆动低点', etf_out: 'ETF 近 5 日净流出', funding_pos: '资金费率为正' },
      deep: { mvrv0: 'MVRV Z 接近或低于 0', fng20: '恐惧贪婪 <20', flow_up: 'ETF 资金流较前 5 日改善' } };
    for (const g of Object.keys(L)) {
      const n = Object.values(r[g]).filter(Boolean).length, t = Object.keys(L[g]).length;
      $('rule_' + g).innerHTML = `<b class="${n === t ? (g === 'risk' ? 'bad' : 'ok') : 'warn'}">${n}/${t} 已触发</b>　` + Object.keys(L[g]).map((k) => `<span class="chk ${r[g][k] ? 'on' : ''}">${r[g][k] ? '●' : '○'} ${L[g][k]}</span>`).join('');
    }
  }

  // ---------- 图表 ----------
  const C = { line: '#253754', txt: '#9db0ca', blue: '#63a4ff', green: '#37d67a', red: '#ff6262', yellow: '#f5bd3c' };
  function baseOpts(extra = {}) {
    return { responsive: true, maintainAspectRatio: false, animation: { duration: 400 }, interaction: { mode: 'index', intersect: false },
      plugins: { legend: { display: false }, tooltip: { backgroundColor: '#101c2f', borderColor: C.line, borderWidth: 1 } },
      scales: { x: { ticks: { color: C.txt, maxTicksLimit: 6, maxRotation: 0 }, grid: { color: 'rgba(37,55,84,.4)' } },
        y: { ticks: { color: C.txt }, grid: { color: 'rgba(37,55,84,.5)' } } }, ...extra };
  }
  function upsert(id, cfg) {
    if (!window.Chart) return;
    if (state.charts[id]) { state.charts[id].data = cfg.data; state.charts[id].options = cfg.options; state.charts[id].update('none'); return; }
    state.charts[id] = new Chart($(id), cfg);
  }
  function drawCharts(R) {
    Chart.defaults.font.family = getComputedStyle(document.body).fontFamily;
    if (R.series.length) {
      const labels = R.series.map((x) => md(x[0]));
      const lv = R.m.levels || { supports: [], resistances: [] };
      const lines = [...lv.supports.map((x) => ({ ...x, c: C.green })), ...lv.resistances.map((x) => ({ ...x, c: C.red }))]
        .map((x) => ({ label: `${x.label} ${fmtUsd(x.p)}`, data: labels.map(() => x.p), borderColor: x.c + '99', borderDash: [4, 4], borderWidth: 1, pointRadius: 0 }));
      upsert('cPrice', { type: 'line', data: { labels, datasets: [{ label: 'BTC', data: R.series.map((x) => x[1]), borderColor: C.blue, backgroundColor: 'rgba(99,164,255,.12)', fill: true, borderWidth: 2, pointRadius: 0, tension: .25 }, ...lines] },
        options: baseOpts({ plugins: { legend: { display: false }, tooltip: { callbacks: { label: (c) => `${c.dataset.label}: ${fmtUsd(c.parsed.y)}` } } } }) });
    }
    if (R.fngArr.length) {
      const col = (v) => v <= 25 ? C.red : v <= 45 ? '#ff9e50' : v <= 55 ? C.yellow : C.green;
      upsert('cFng', { type: 'bar', data: { labels: R.fngArr.map((x) => md(x.date)), datasets: [{ data: R.fngArr.map((x) => x.v), backgroundColor: R.fngArr.map((x) => col(x.v)), borderRadius: 2 }] },
        options: baseOpts({ scales: { x: { ticks: { color: C.txt, maxTicksLimit: 6, maxRotation: 0 }, grid: { display: false } }, y: { min: 0, max: 100, ticks: { color: C.txt }, grid: { color: 'rgba(37,55,84,.5)' } } } }) });
    }
    if (R.mvHist.length) {
      const h = R.mvHist; const labels = h.map((x) => x[0].slice(2).replace('-', '/').slice(0, 5));
      upsert('cMvrv', { type: 'line', data: { labels, datasets: [{ label: 'Z', data: h.map((x) => x[1]), borderColor: C.yellow, borderWidth: 2, pointRadius: 0, tension: .2 }, { label: '0（深度低估线）', data: h.map(() => 0), borderColor: C.green + '99', borderDash: [4, 4], borderWidth: 1, pointRadius: 0 }] },
        options: baseOpts() });
    }
    if (R.etf) {
      const f = R.etf.flows;
      upsert('cEtf', { type: 'bar', data: { labels: f.map((x) => md(x.date)), datasets: [{ data: f.map((x) => x.musd), backgroundColor: f.map((x) => x.musd >= 0 ? C.green : C.red), borderRadius: 3 }] },
        options: baseOpts({ plugins: { legend: { display: false }, tooltip: { callbacks: { label: (c) => fmtM(c.parsed.y) } } } }) });
    }
  }

  // ---------- 状态与刷新 ----------
  function setLive({ ok, total }) {
    const dot = $('liveDot'); const t = new Date().toLocaleTimeString('zh-CN', { hour12: false });
    if (ok === total) { dot.className = 'dot on'; $('liveText').textContent = `实时数据已连接 · ${t}`; }
    else if (ok > 0) { dot.className = 'dot partial'; $('liveText').textContent = `部分实时数据可用（${ok}/${total}）· ${t}`; }
    else { dot.className = 'dot off'; $('liveText').textContent = `实时接口不可用，显示每日快照 · ${t}`; }
  }
  let left = 60, ticks = 0;
  async function full() {
    try { await loadSnapshot(); } catch (e) { console.warn('snapshot', e); }
    const st = await loadLive(false); setLive(st); render();
  }
  async function quick() { const st = await loadLive(true); if (st.ok) render(); }
  $('refreshBtn').addEventListener('click', () => { left = 60; full(); });
  setInterval(() => {
    left--; if (left <= 0) { left = 60; ticks++; ticks % 30 === 0 ? full() : quick(); }
    $('countdown').textContent = left;
  }, 1000);
  document.querySelectorAll('.value').forEach((e) => e.classList.add('skeleton'));
  full();
})();
