# CrewRouter 流量监测

源站响应在发送前按实际压缩后的字节数聚合，写入
`/data/CrewRouter/data/traffic-YYYY-MM-DD.jsonl`。每个记录保留方法、路径、
状态码、编码、请求数和响应字节，不记录查询参数。

`crewrouter-traffic-monitor.timer` 每分钟更新 `/run/crewrouter-traffic-status`，
格式为：状态、原因、时间戳、过去 1 小时源站字节、过去 24 小时源站字节、
ESA 手工填入的小时流量、源站是否健康、公网 HTTP 状态码、公网最近探测时间、
公网状态、源站状态。它不能读取 ESA 的云端控制台，也不把源站字节直接当成
ESA 计费字节。`CREWROUTER_ESA_HOURLY_BYTES` 只用于填写人工观察值。

监测脚本每 5 分钟向 `https://router.bloret.net/api/version` 发起一次公网探测
（可用 `CREWROUTER_TRAFFIC_PUBLIC_PROBE=0` 关闭，或用
`CREWROUTER_TRAFFIC_PUBLIC_PROBE_INTERVAL_SECONDS` 调整间隔）。公网返回 HTTP
429 时原因记为 `esa-429`，连接失败时记为 `public-unreachable`，都会触发告警。
源站 `/api/version` 仍然每分钟检查一次。

配置阈值（例如 320 MiB 每小时或 8 GiB 每天）：

```sh
systemctl edit crewrouter-traffic-monitor.service
# [Service]
# Environment=CREWROUTER_TRAFFIC_MAX_BYTES_PER_HOUR=335544320
# Environment=CREWROUTER_TRAFFIC_MAX_BYTES_PER_DAY=8589934592
```

源站不可用、公网 429、公网不可达或源站字节超过阈值时，状态文件记录原因并写入
系统日志，同时创建 `/run/crewrouter-traffic-alert`。设置
`CREWROUTER_TRAFFIC_WEBHOOK` 后，同一原因在恢复前只发送一次 HTTP POST JSON；
发送成功后写入 `/run/crewrouter-traffic-webhook-sent`，恢复后自动清除。

报告命令：

```sh
npm run traffic:report -- 7
cat /run/crewrouter-traffic-status
```

安装：

```sh
install -m 755 deploy/crewrouter-traffic-monitor.sh /usr/local/sbin/crewrouter-traffic-monitor
install -m 644 deploy/crewrouter-traffic-monitor.service /etc/systemd/system/
install -m 644 deploy/crewrouter-traffic-monitor.timer /etc/systemd/system/
systemctl daemon-reload
systemctl enable --now crewrouter-traffic-monitor.timer
```
