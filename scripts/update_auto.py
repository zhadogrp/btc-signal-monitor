#!/usr/bin/env python3
"""每日自动采集可程序化获取的数据，写入 site/data.json 的 auto 字段。
人工/检索类字段（ETF 资金流、SOPR 最新值、价位、点评）由每日任务写入 manual 字段。"""
import json, csv, io, statistics, urllib.request, datetime, pathlib, sys
ROOT = pathlib.Path(__file__).resolve().parent.parent
DATA = ROOT / "site" / "data.json"
UA = {"User-Agent": "Mozilla/5.0 btc-monitor"}

def get(url, timeout=90):
    import subprocess
    return subprocess.run(["curl", "-sfL", "--retry", "3", "--retry-delay", "2", "--retry-all-errors", "-m", str(timeout), url], check=True, capture_output=True).stdout

def fred(series, n=400):
    start = (datetime.date.today() - datetime.timedelta(days=int(n * 1.6))).isoformat()
    rows = list(csv.reader(io.StringIO(get(f"https://fred.stlouisfed.org/graph/fredgraph.csv?id={series}&cosd={start}").decode())))[1:]
    rows = [(d, float(v)) for d, v in rows if v not in ("", ".")]
    return rows[-n:]

def mvrvz():
    u = "https://community-api.coinmetrics.io/v4/timeseries/asset-metrics?assets=btc&metrics=CapMrktCurUSD,CapMVRVCur,PriceUSD&frequency=1d&page_size=10000"
    rows = []
    while u:
        d = json.loads(get(u)); rows += d["data"]; u = d.get("next_page_url")
    rows = [r for r in rows if r.get("CapMVRVCur") and r.get("CapMrktCurUSD")]
    mc = [float(r["CapMrktCurUSD"]) for r in rows]
    out = []; s = s2 = 0.0
    for i, r in enumerate(rows):
        m = mc[i]; s += m; s2 += m * m; n = i + 1
        sd = max((s2 / n - (s / n) ** 2), 0) ** 0.5
        if n > 365 and sd > 0:
            rc = m / float(r["CapMVRVCur"])
            out.append([r["time"][:10], round((m - rc) / sd, 4), round(float(r["CapMVRVCur"]), 4), round(float(r["PriceUSD"]), 2), round(float(r["PriceUSD"]) / float(r["CapMVRVCur"]), 0)])
    mvrvz.sd = sd
    return out  # [date, z, mvrv, price, realized_price]

def sopr_delayed():
    d = json.loads(get("https://bitcoin-data.com/v1/sopr?size=120"))
    return [[x["d"], round(float(x["sopr"]), 4)] for x in d if x.get("sopr") is not None]

def spot():
    d = json.loads(get("https://api.coingecko.com/api/v3/simple/price?ids=bitcoin&vs_currencies=usd&include_24hr_change=true"))["bitcoin"]
    return {"price": d["usd"], "chg24": d["usd_24h_change"]}

def price90():
    d = json.loads(get("https://api.coingecko.com/api/v3/coins/bitcoin/market_chart?vs_currency=usd&days=90&interval=daily"))
    return [[datetime.datetime.fromtimestamp(t / 1000, datetime.timezone.utc).strftime("%Y-%m-%d"), round(p, 2)] for t, p in d["prices"]]

def fng():
    d = json.loads(get("https://api.alternative.me/fng/?limit=60"))["data"]
    return [{"v": int(x["value"]), "cls": x["value_classification"], "date": datetime.datetime.fromtimestamp(int(x["timestamp"]), datetime.timezone.utc).strftime("%Y-%m-%d")} for x in reversed(d)]

def main():
    data = json.loads(DATA.read_text()) if DATA.exists() else {}
    auto = data.get("auto", {}); errs = []
    for key, fn in [("tips10", lambda: fred("DFII10", 260)), ("fed_upper", lambda: fred("DFEDTARU", 400)),
                    ("fed_lower", lambda: fred("DFEDTARL", 400)), ("dgs10", lambda: fred("DGS10", 260)),
                    ("mvrvz", lambda: mvrvz()[-730:]), ("mvrv_sd", lambda: [mvrvz.sd]), ("sopr_delayed", sopr_delayed), ("spot", spot), ("price90", price90), ("fng", fng)]:
        try:
            try:
                auto[key] = fn()
            except Exception:
                import time; time.sleep(8); auto[key] = fn()
            print("ok", key, str(auto[key])[-80:])
        except Exception as e:
            errs.append(f"{key}: {e}"); print("FAIL", key, e, file=sys.stderr)
    auto["fetched_at"] = datetime.datetime.now(datetime.timezone.utc).strftime("%Y-%m-%dT%H:%M:%SZ")
    auto["errors"] = errs
    data["auto"] = auto
    mf = ROOT / "scripts" / "manual.json"
    if mf.exists():
        data["manual"] = json.loads(mf.read_text())
    DATA.write_text(json.dumps(data, ensure_ascii=False, separators=(",", ":")))
    print("written", DATA, DATA.stat().st_size, "bytes; errors:", errs)

if __name__ == "__main__":
    main()
