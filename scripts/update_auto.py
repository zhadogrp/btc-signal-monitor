#!/usr/bin/env python3
"""BTC 信号监测器：每日全自动采集 + 规则评分 + 历史快照。
无需人工字段，GitHub Actions 每日运行后提交 site/data.json。
单个数据源失败时保留上一次的值并记录到 auto.errors。"""
import json, csv, io, re, html, subprocess, datetime as dt, pathlib, sys, time

ROOT = pathlib.Path(__file__).resolve().parent.parent
DATA = ROOT / "site" / "data.json"
TODAY = dt.datetime.now(dt.timezone.utc).date()

# 美联储公布的 2027 年修订日程（2026-11-12）；10/26-27 为策略会议，不作利率决议
FOMC = ["2026-12-09", "2027-01-27", "2027-03-17", "2027-04-28", "2027-06-09",
        "2027-07-28", "2027-09-15", "2027-11-17", "2028-01-26"]


def get(url, timeout=60):
    return subprocess.run(["curl", "-sfL", "--compressed", "-A", "Mozilla/5.0 (Macintosh) btc-monitor",
                           "--retry", "3", "--retry-delay", "3", "--retry-all-errors", "-m", str(timeout), url],
                          check=True, capture_output=True).stdout


def jget(url):
    return json.loads(get(url))


# ---------------- 采集 ----------------
def fred(series, n=400):
    start = (TODAY - dt.timedelta(days=int(n * 1.6) + 10)).isoformat()
    rows = list(csv.reader(io.StringIO(get(f"https://fred.stlouisfed.org/graph/fredgraph.csv?id={series}&cosd={start}").decode())))[1:]
    return [(d, float(v)) for d, v in rows if v not in ("", ".")][-n:]


def coinmetrics():
    u = ("https://community-api.coinmetrics.io/v4/timeseries/asset-metrics?assets=btc"
         "&metrics=CapMrktCurUSD,CapMVRVCur,PriceUSD&frequency=1d&page_size=10000")
    rows = []
    while u:
        d = jget(u); rows += d["data"]; u = d.get("next_page_url")
    rows = [r for r in rows if r.get("CapMVRVCur") and r.get("CapMrktCurUSD")]
    out, s, s2 = [], 0.0, 0.0
    for i, r in enumerate(rows):
        m = float(r["CapMrktCurUSD"]); s += m; s2 += m * m; n = i + 1
        sd = max(s2 / n - (s / n) ** 2, 0) ** 0.5
        if n > 365 and sd > 0:
            mv, p = float(r["CapMVRVCur"]), float(r["PriceUSD"])
            out.append([r["time"][:10], round((m - m / mv) / sd, 4), round(mv, 4), round(p, 2), round(p / mv, 0)])
    return out, sd  # [date, z, mvrv, price, realized]


def sopr():
    d = jget("https://bitcoin-data.com/v1/sopr?size=120")
    return [[x["d"], round(float(x["sopr"]), 4)] for x in d if x.get("sopr") is not None]


def cost_basis(kind):
    k = {"sth": "sthRealizedPrice", "lth": "lthRealizedPrice"}[kind]
    d = jget(f"https://bitcoin-data.com/v1/{kind}-realized-price/last")
    return {"date": d["d"], "p": round(float(d[k]))}


def spot():
    d = jget("https://api.coingecko.com/api/v3/simple/price?ids=bitcoin&vs_currencies=usd&include_24hr_change=true")["bitcoin"]
    return {"price": d["usd"], "chg24": d["usd_24h_change"]}


def price90():
    d = jget("https://api.coingecko.com/api/v3/coins/bitcoin/market_chart?vs_currency=usd&days=90&interval=daily")
    return [[dt.datetime.fromtimestamp(t / 1000, dt.timezone.utc).strftime("%Y-%m-%d"), round(p, 2)] for t, p in d["prices"]]


def fng():
    d = jget("https://api.alternative.me/fng/?limit=60")["data"]
    return [{"v": int(x["value"]), "cls": x["value_classification"],
             "date": dt.datetime.fromtimestamp(int(x["timestamp"]), dt.timezone.utc).strftime("%Y-%m-%d")} for x in reversed(d)]


MONTHS = ["january", "february", "march", "april", "may", "june", "july", "august",
          "september", "october", "november", "december"]


def num(s):
    s = s.replace(",", "").replace("−", "-").strip()
    if s in ("", "-", "–", "—"): return 0.0
    neg = s.startswith("(") and s.endswith(")")
    v = float(s.strip("()"))
    return -v if neg else v


def etf_tftc():
    """TFTC 月度页面（Farside 口径，美元百万）：当月 + 上月。"""
    flows = {}
    first = TODAY.replace(day=1)
    for d in (first - dt.timedelta(days=1), TODAY):
        url = f"https://www.tftc.io/bitcoin-etf-flows/{MONTHS[d.month - 1]}-{d.year}"
        try:
            h = get(url).decode("utf-8", "ignore")
        except Exception as e:
            print("tftc miss", url, e, file=sys.stderr); continue
        for r in re.findall(r"<tr.*?</tr>", h, re.S):
            cells = [html.unescape(re.sub(r"<[^>]+>", "", c)).strip() for c in re.findall(r"<t[dh][^>]*>(.*?)</t[dh]>", r, re.S)]
            if len(cells) < 5: continue
            try:
                day = dt.datetime.strptime(cells[0], "%b %d, %Y").date().isoformat()
                flows[day] = round(num(cells[-1]), 1)
            except ValueError:
                continue
    if not flows: raise RuntimeError("TFTC 无数据")
    return {"flows": [{"date": k, "musd": v} for k, v in sorted(flows.items())][-30:], "source": "TFTC / Farside",
            "url": f"https://www.tftc.io/bitcoin-etf-flows/{MONTHS[TODAY.month - 1]}-{TODAY.year}"}


def etf_bgeo(prices):
    """备用：BGeometrics 每日净流（BTC）× 当日收盘价 → 百万美元。"""
    d = jget("https://bitcoin-data.com/v1/etf-flow-btc")[-30:]
    px = dict((x[0], x[3]) for x in prices)
    out = [{"date": x["d"], "musd": round(float(x["etfFlow"]) * px.get(x["d"], prices[-1][3]) / 1e6, 1)} for x in d]
    return {"flows": out, "source": "BGeometrics（BTC 数量 × 收盘价估算）", "url": "https://bitcoin-data.com/"}


def funding():
    out = {}
    try:
        d = jget("https://www.okx.com/api/v5/public/funding-rate?instId=BTC-USDT-SWAP")["data"][0]
        out["okx"] = float(d["fundingRate"]) * 100  # 每 8 小时，%
    except Exception as e:
        print("okx", e, file=sys.stderr)
    try:
        d = jget("https://www.deribit.com/api/v2/public/ticker?instrument_name=BTC-PERPETUAL")["result"]
        out["deribit"] = float(d["funding_8h"]) * 100
        out["oi_usd"] = float(d.get("open_interest", 0))
    except Exception as e:
        print("deribit", e, file=sys.stderr)
    if "okx" not in out and "deribit" not in out: raise RuntimeError("资金费率全部失败")
    return out


# ---------------- 计算 ----------------
def ema(vals, n):
    k, e = 2 / (n + 1), vals[0]
    for v in vals[1:]: e = v * k + e * (1 - k)
    return e


def score(z, so, f, e5):
    d = {"mvrv": None if z is None else 25 if z < 0 else 18 if z < .5 else 12 if z < 1 else 5 if z < 2 else 0,
         "sopr": None if so is None else 25 if so < .98 else 18 if so < 1 else 8 if so < 1.02 else 0,
         "fng": None if f is None else 25 if f <= 20 else 18 if f <= 30 else 10 if f <= 45 else 5 if f <= 55 else 0,
         "etf": None if e5 is None else 25 if e5 > 1000 else 15 if e5 > 0 else 5 if e5 > -500 else 0}
    v = [x for x in d.values() if x is not None]
    return d, (round(sum(v) / (25 * len(v)) * 100) if v else None)


def fmt(p): return f"${p:,.0f}"
def fm(v): return ("+" if v >= 0 else "−") + f"${abs(v):,.1f}m"
def md(iso): return f"{int(iso[5:7])}/{int(iso[8:10])}"


def derive(a, hist):
    """由自动数据生成价位、宏观、事件、策略点评与历史快照。"""
    mv = a.get("mvrvz") or []
    px_hist = [[r[0], r[3]] for r in mv]
    price = a.get("spot", {}).get("price") or (px_hist[-1][1] if px_hist else None)
    closes = [x[1] for x in px_hist]
    der = {}

    # 价位：实现价格 / STH / LTH 成本、50 & 200 日 EMA、30 日摆动高低点
    lv = []
    if mv: lv.append({"p": mv[-1][4], "label": "全市场实现价格"})
    if a.get("sth"): lv.append({"p": a["sth"]["p"], "label": "短期持有者成本"})
    if a.get("lth"): lv.append({"p": a["lth"]["p"], "label": "长期持有者成本"})
    if len(closes) > 220:
        der["ema50"], der["ema200"] = round(ema(closes[-400:], 50)), round(ema(closes[-600:], 200))
        lv += [{"p": der["ema50"], "label": "50 日 EMA"}, {"p": der["ema200"], "label": "200 日 EMA"}]
    p90 = a.get("price90") or px_hist[-90:]
    if len(p90) > 30:
        w = p90[-31:-1]
        lo = min(w, key=lambda x: x[1]); hi = max(w, key=lambda x: x[1])
        lv += [{"p": round(lo[1]), "label": f"30 日摆动低点（{md(lo[0])}）"}, {"p": round(hi[1]), "label": f"30 日摆动高点（{md(hi[0])}）"}]
    if price:
        der["levels"] = {"supports": sorted([x for x in lv if x["p"] <= price], key=lambda x: -x["p"]),
                         "resistances": sorted([x for x in lv if x["p"] > price], key=lambda x: x["p"])}

    # 联储
    up = a.get("fed_upper") or []
    nxt = next((d for d in FOMC if d >= TODAY.isoformat()), None)
    last_mtg = max([d for d in FOMC if d < TODAY.isoformat()] or [None], key=lambda x: x or "")
    der["fed"] = {"next_meeting": nxt, "last_meeting": last_mtg}
    if up and last_mtg:
        before = [v for d, v in up if d < last_mtg]; after = [v for d, v in up if d > last_mtg]
        if before and after:
            ch = round((after[-1] - before[-1]) * 100)
            der["fed"]["decision"] = "维持不变" if ch == 0 else f"{'加息' if ch > 0 else '降息'} {abs(ch)}bp"

    # 跨资产
    ca = []
    for k, name in (("ndx", "纳斯达克综指"), ("spx", "标普 500")):
        s = a.get(k) or []
        if len(s) > 6: ca.append(f"{name} {md(s[-1][0])} {(s[-1][1] / s[-2][1] - 1) * 100:+.1f}%（5 日 {(s[-1][1] / s[-6][1] - 1) * 100:+.1f}%）")
    s = a.get("usd") or []
    if len(s) > 22: ca.append(f"美元广义指数 {s[-1][1]:.1f}（近一月 {(s[-1][1] / s[-22][1] - 1) * 100:+.1f}%）")
    der["cross_asset"] = "；".join(ca)

    # ETF 统计
    flows = (a.get("etf") or {}).get("flows") or []
    e5 = sum(x["musd"] for x in flows[-5:]) if flows else None
    streak, sign = 0, None
    for x in reversed(flows):
        sg = x["musd"] > 0
        if sign is None: sign = sg
        if sg != sign or x["musd"] == 0: break
        streak += 1
    mtd = sum(x["musd"] for x in flows if x["date"][:7] == TODAY.isoformat()[:7])
    der["etf_stats"] = {"sum5": e5, "streak": streak, "streak_in": bool(sign), "mtd": round(mtd, 1)}

    # 评分
    so = (a.get("sopr") or [[None, None]])[-1]
    fg = (a.get("fng") or [{}])[-1].get("v")
    z = mv[-1][1] if mv else None
    dims, total = score(z, so[1], fg, e5)
    der["score"] = {"dims": dims, "total": total}

    # 规则监测
    sopr_s = a.get("sopr") or []
    sopr_reclaim = len(sopr_s) > 6 and sopr_s[-1][1] >= 1 and all(x[1] < 1 for x in sopr_s[-6:-1])
    lvls = der.get("levels", {"supports": [], "resistances": []})
    swing_lo = next((x["p"] for x in lv if x["label"].startswith("30 日摆动低点")), None)
    rate = (a.get("funding") or {}).get("okx", (a.get("funding") or {}).get("deribit"))
    rules = {
        "bottom": {"sopr_reclaim": sopr_reclaim, "etf_3in": streak >= 3 and bool(sign),
                   "reclaim_res": bool(der.get("ema200") and price and price > der["ema200"])},
        "risk": {"break_low": bool(swing_lo and price and price < swing_lo), "etf_out": bool(e5 is not None and e5 < 0),
                 "funding_pos": bool(rate is not None and rate > 0)},
        "deep": {"mvrv0": bool(z is not None and z < 0.1), "fng20": bool(fg is not None and fg < 20),
                 "flow_up": bool(len(flows) >= 10 and sum(x["musd"] for x in flows[-5:]) > sum(x["musd"] for x in flows[-10:-5]))},
    }
    der["rules"] = rules

    # 策略点评（规则生成）
    parts = []
    head = "底部共振已确认" if total and total >= 75 else "底部条件较强" if total and total >= 50 else "底部条件部分满足、等待确认" if total and total >= 30 else "不具备底部共振"
    parts.append(f"四维共振 {total}%，{head}" + ("（资金面未确认）" if total and total >= 50 and dims["etf"] == 0 else "") + "。")
    if z is not None: parts.append(f"MVRV Z {z:.2f}，" + ("已进入历史深度低估区；" if z < 0 else "接近深度低估线；" if z < .5 else "处于积累区；" if z < 1 else "估值不支持抄底；"))
    if fg is not None: parts.append(f"恐惧贪婪 {fg}，" + ("情绪极度悲观，逆向信号强。" if fg <= 20 else "情绪偏恐惧。" if fg <= 45 else "情绪不提供逆向支持。"))
    if e5 is not None: parts.append(f"ETF 近 5 日 {fm(e5)}，" + (f"已连续 {streak} 日净流入，资金面开始确认。" if sign and streak >= 3 else "资金面是主要缺口。" if e5 < 0 else "资金面转暖但尚未形成连续流入。"))
    if all(rules["bottom"].values()): parts.append("底部确认三条件全部满足，可视为趋势反转的初步确认。")
    elif all(rules["risk"].values()): parts.append(f"风险加剧条件全部触发（跌破 {fmt(swing_lo)}、ETF 流出、资金费率为正），短线仍可能下探下一档支撑。")
    elif all(rules["deep"].values()): parts.append("深度底部条件全部满足，属高胜率分批配置窗口。")
    sup = lvls["supports"][:2]; res = lvls["resistances"][:1]
    if sup or res:
        parts.append("关注：" + "、".join(f"下方 {fmt(x['p'])}（{x['label']}）" for x in sup) + ("；" if sup and res else "") + "、".join(f"上方 {fmt(x['p'])}（{x['label']}）" for x in res) + "。")
    parts.append("建议以分批、小仓位方式应对，ETF 恢复连续净流入或 SOPR 重新站上 1 为底部确认的关键信号。")
    der["note"] = "".join(parts)

    # 历史快照（每日一条）
    snap = {"date": TODAY.isoformat(), "price": round(price) if price else None, "z": z, "sopr": so[1], "sopr_date": so[0],
            "fng": fg, "etf5": round(e5, 1) if e5 is not None else None, "score": total,
            "tips": (a.get("tips10") or [[None, None]])[-1][1], "fed_up": up[-1][1] if up else None}
    hist = [h for h in hist if h["date"] != snap["date"]] + [snap]
    hist = sorted(hist, key=lambda h: h["date"])[-400:]

    # 自动事件
    ev = []
    for x in flows[-15:]:
        if abs(x["musd"]) >= 400: ev.append({"date": x["date"], "text": f"现货 ETF 单日{'净流入' if x['musd'] > 0 else '净流出'} {fm(x['musd'])}"})
    if streak >= 3: ev.append({"date": flows[-1]["date"], "text": f"ETF 连续 {streak} 个交易日{'净流入' if sign else '净流出'}"})
    for i in range(max(1, len(px_hist) - 20), len(px_hist)):
        c = (px_hist[i][1] / px_hist[i - 1][1] - 1) * 100
        if abs(c) >= 5: ev.append({"date": px_hist[i][0], "text": f"BTC 单日{'上涨' if c > 0 else '下跌'} {abs(c):.1f}% 至 {fmt(px_hist[i][1])}"})
    fa = a.get("fng") or []
    for i in range(max(1, len(fa) - 20), len(fa)):
        if (fa[i]["v"] < 20) != (fa[i - 1]["v"] < 20):
            ev.append({"date": fa[i]["date"], "text": f"恐惧贪婪{'进入' if fa[i]['v'] < 20 else '离开'}极度恐惧区（{fa[i]['v']}）"})
    for i in range(max(1, len(sopr_s) - 20), len(sopr_s)):
        if (sopr_s[i][1] >= 1) != (sopr_s[i - 1][1] >= 1):
            ev.append({"date": sopr_s[i][0], "text": f"SOPR {'站回' if sopr_s[i][1] >= 1 else '跌破'} 1（{sopr_s[i][1]:.3f}）"})
    for i in range(1, len(up)):
        if up[i][1] != up[i - 1][1] and up[i][0] >= (TODAY - dt.timedelta(days=120)).isoformat():
            ch = round((up[i][1] - up[i - 1][1]) * 100)
            ev.append({"date": up[i][0], "text": f"联邦基金目标区间{'上调' if ch > 0 else '下调'} {abs(ch)}bp 至上限 {up[i][1]:.2f}%"})
    der["events"] = sorted(ev, key=lambda e: e["date"], reverse=True)[:10]
    return der, hist


def backfill(a, days=30):
    """首次运行时用已有序列回填近 30 日快照，使对比表与评分走势立即可用。"""
    asof = lambda s, d: next((x for x in reversed(s) if x[0] <= d), None)
    mv, so = a.get("mvrvz") or [], a.get("sopr") or []
    fg = [[x["date"], x["v"]] for x in a.get("fng") or []]
    fl = (a.get("etf") or {}).get("flows") or []
    tips, up = a.get("tips10") or [], a.get("fed_upper") or []
    out = []
    for i in range(days, 0, -1):
        d = (TODAY - dt.timedelta(days=i)).isoformat()
        m, s, f = asof(mv, d), asof(so, d), asof(fg, d)
        f5 = [x["musd"] for x in fl if x["date"] <= d][-5:]
        e5 = sum(f5) if len(f5) == 5 else None
        _, tot = score(m and m[1], s and s[1], f and f[1], e5)
        out.append({"date": d, "price": round(m[3]) if m else None, "z": m and m[1], "sopr": s and s[1], "sopr_date": s and s[0],
                    "fng": f and f[1], "etf5": round(e5, 1) if e5 is not None else None, "score": tot,
                    "tips": (asof(tips, d) or [None, None])[1], "fed_up": (asof(up, d) or [None, None])[1], "backfill": True})
    return out


def main():
    data = json.loads(DATA.read_text()) if DATA.exists() else {}
    a = data.get("auto", {}); errs = []
    cm = {}

    def cmfn():
        rows, sd = coinmetrics(); cm["sd"] = sd; return rows[-730:]

    jobs = [("tips10", lambda: fred("DFII10", 260)), ("fed_upper", lambda: fred("DFEDTARU", 400)),
            ("fed_lower", lambda: fred("DFEDTARL", 400)), ("dgs10", lambda: fred("DGS10", 260)),
            ("ndx", lambda: fred("NASDAQCOM", 30)), ("spx", lambda: fred("SP500", 30)), ("usd", lambda: fred("DTWEXBGS", 40)),
            ("mvrvz", cmfn), ("sopr", sopr), ("sth", lambda: cost_basis("sth")), ("lth", lambda: cost_basis("lth")),
            ("spot", spot), ("price90", price90), ("fng", fng), ("funding", funding)]
    for key, fn in jobs:
        try:
            try: a[key] = fn()
            except Exception: time.sleep(8); a[key] = fn()
            print("ok", key)
        except Exception as e:
            errs.append(f"{key}: {str(e)[:100]}"); print("FAIL", key, e, file=sys.stderr)
    if cm.get("sd"): a["mvrv_sd"] = [cm["sd"]]
    try:
        a["etf"] = etf_tftc(); print("ok etf tftc")
    except Exception as e:
        errs.append(f"etf_tftc: {e}")
        try: a["etf"] = etf_bgeo(a["mvrvz"]); print("ok etf bgeo")
        except Exception as e2: errs.append(f"etf_bgeo: {e2}")
    a.pop("sopr_delayed", None)
    a["fetched_at"] = dt.datetime.now(dt.timezone.utc).strftime("%Y-%m-%dT%H:%M:%SZ")
    a["errors"] = errs
    hist = data.get("history", [])
    if len(hist) < 7: hist = backfill(a) + hist
    der, hist = derive(a, hist)
    out = {"auto": a, "derived": der, "history": hist}
    DATA.write_text(json.dumps(out, ensure_ascii=False, separators=(",", ":")))
    print("written", DATA.stat().st_size, "bytes; score", der["score"]["total"], "; errors:", errs)
    # 关键源全部失败时让工作流报错，便于在 Actions 中看到
    if not a.get("spot") and not a.get("mvrvz"): sys.exit(1)


if __name__ == "__main__":
    main()
