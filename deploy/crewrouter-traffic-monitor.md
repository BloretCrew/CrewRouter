# CrewRouter 流量监测

源站响应在发送前按实际压缩后的字节数聚合，写入
`/data/CrewRouter/data/traffic-YYYY-MM-DD.jsonl`。每个记录保留方法、路径、
状态码、编码、请求数和响应字节，不记录查询参数。

`crewrouter-traffic-monitor.timer` 每分钟更新 `/run/crewrouter-traffic-status`，
格式为：状态、原因、时间戳、过去 1 小时源站字节、过去 24 小时源站字节、
ESA 手工填入的小时流量、健康状态。它不能读取 ESA 的云端控制台，也不把源站
字节直接当成 ESA 计费字节。`CREWROUTER_ESA_HOURLY_BYTES` 只用于填写人工观察值。

配置阈值（例如 320 MiB 每小时或 8 GiB 每天）：

```sh
systemctl edit crewrouter-traffic-monitor.service
# [Service]
# Environment=CREWROUTER_TRAFFIC_MAX_BYTES_PER_HOUR=335544320
# Environment=CREWROUTER_TRAFFIC_MAX_BYTES_PER_DAY=8589934592
```

触发阈值后，状态文件记录原因并写入系统日志，同时创建
`/run/crewrouter-traffic-alert`。设置 `CREWROUTER_TRAFFIC_WEBHOOK` 后，
同一原因在恢复前只发送一次 HTTP POST JSON；这个地址由服务环境指定。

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
