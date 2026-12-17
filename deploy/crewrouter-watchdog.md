# CrewRouter 自动恢复

`crewrouter-watchdog.timer` 每 30 秒运行一次本地检查。服务未运行或
`http://127.0.0.1:20003/api/version` 请求失败持续至少 60 秒后，检查器会重启服务；
启动、停止和重载过程不受干扰。实际恢复时间受检查间隔和服务启动时间影响。
检查记录存放在 `/run`，机器重启后重新计时。该检查无法覆盖公网入口和上游服务故障。

安装到此服务器：

```sh
install -m 755 deploy/crewrouter-watchdog.sh /usr/local/sbin/crewrouter-watchdog
install -m 644 deploy/crewrouter-watchdog.service deploy/crewrouter-watchdog.timer /etc/systemd/system/
systemctl daemon-reload
systemctl enable --now crewrouter-watchdog.timer
```

计划停机前，先运行 `systemctl stop crewrouter-watchdog.timer`，否则检查器会重新启动服务。
维护完成后运行 `systemctl start crewrouter-watchdog.timer`。检查日志使用
`journalctl -u crewrouter-watchdog.service`。
