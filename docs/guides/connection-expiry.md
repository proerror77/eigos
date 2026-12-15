# 连接到期提醒

`scripts/connection-expiry.mjs` 在服务主机上只读检查连接的启用状态和有效期。它只读本地配置元数据，不打开配置指向的密钥文件，不调用供应商、不更改授权、不发送外部消息。即使所有期限正常，仍须用受授权的 PA 单独核实真实查询结果。

## 监控范围

| 配置 | 检查对象 |
| --- | --- |
| `EIGOS_SERVICE_CONNECTION_FILE` | 飞猪 Fliggy 和 RollingGo 的每条连接 |
| `EIGOS_DIDI_CONNECTION_FILE` | 服务端滴滴连接 |
| `EIGOS_AMAP_CONNECTION_FILE` | 账号高德地图连接 |
| `EIGOS_BETA_AMAP_CONNECTION_FILE` | Beta 高德地图共享查询连接 |
| `EIGOS_BETA_FLYAI_TRIAL_UNTIL` | Beta 飞猪试用截止时间 |

程序检查上述全部来源。它接受单条或数组形式的元数据，忽略其他供应商，按 UTC 比较有效期。连接文件须为运行用户持有的私有普通文件，使用绝对路径，不允许符号链接或多重硬链接。脚本不验证供应商凭据、业务授权、实际连接文件的完整结构或账号库中单独绑定的密钥。

## 安装并读回

以已有的 EIGOS 服务用户在已验证的源码目录运行。示例使用 Linux 用户服务和 Node.js 22，用户服务管理器应已常驻。安装前核对 service 中的 Node 路径与运行环境文件。将脚本放在独立维护目录可避免清理旧版本时移除检查程序。

```sh
install -d -m 0700 "$HOME/.local/share/eigos/maintenance"
install -m 0700 scripts/connection-expiry.mjs "$HOME/.local/share/eigos/maintenance/"
mkdir -p "$HOME/.config/systemd/user"
install -m 0644 deploy/vm/eigos-connection-expiry.service deploy/vm/eigos-connection-expiry.timer "$HOME/.config/systemd/user/"
systemctl --user daemon-reload
systemctl --user enable --now eigos-connection-expiry.timer
systemctl --user start eigos-connection-expiry.service
systemctl --user list-timers eigos-connection-expiry.timer
systemctl --user show eigos-connection-expiry.service -p Result -p ExecMainStatus
journalctl --user -u eigos-connection-expiry.service --since today -o cat
```

定时器每天按主机本地时间 09:00 运行，错过后会在下次启动补查。运维人员可以用 `journalctl --user -u eigos-connection-expiry.service -p warning --since today -o cat` 查看当天需要处理的记录。无需启动定时器也可以单独执行检查。

```sh
/usr/local/bin/node --env-file="$HOME/.local/share/eigos/primary/ontology-runtime/server.env" \
  "$HOME/.local/share/eigos/maintenance/connection-expiry.mjs"
```

## 日志与处置

每条 JSON 日志只列出配置项名称、来源、状态、适用时的 UTC 到期时间、处理建议和从 0 开始的数组下标。下标仅用于定位当次配置，应在原主机核实对应账号。完整检查退出码取最高严重度。

| 退出码 | 状态 | 处置 |
| --- | --- | --- |
| 0 | `ok` | 启用且余期大于七天 |
| 1 | `expiring`、`no_expiry` | 剩余七天或更少时每日提醒。滴滴允许没有截止时间，此时提示核对期限。服务以成功状态结束，日志级别为 warning |
| 2 | `expired`、`inactive`、`missing`、`invalid` | 服务标记失败并写入错误日志。确认是否主动停用，核实来源配置、私有文件权限、授权与有效期 |

收到提醒后，由有权管理该连接的人核实有效授权和续期条件。完成变更后先重新执行检查，再通过原账号进行只读查询并核实供应商结果。仅延长日期不能证明上游仍可用。
