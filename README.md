# BTC 信号监测器（每日自动更新）

- `scripts/update_auto.py`：采集 CoinGecko、alternative.me、CoinMetrics、BGeometrics、TFTC/Farside、OKX/Deribit、FRED，计算四维底部共振评分、价位、规则触发、事件与策略点评，并追加每日历史快照，写入 `site/data.json`。
- `.github/workflows/daily.yml`：每日 13:30 UTC 运行并提交快照；仓库为公开时自动部署到 GitHub Pages。
- `site/`：静态看板。打开页面时实时读取价格、情绪与 MVRV，失败时回退到每日快照。

本地预览：`python3 scripts/update_auto.py && python3 -m http.server -d site`
