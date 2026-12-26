# 更新日志

## 1.1.0

- 改善多出口网络下的中继连接。服务默认从 Tailscale 的 CallMeMaybe 记录和活跃直连中补充公网 IPv4，保留已有 NetMap 和手动规则。
- 新增 `sudo uurelay setstun --auto`。从 UU 租约探测并维护最多 3 个 STUN 节点，连续复测确认后更新整个 tailnet。自动维护默认关闭，全部探测失败时保留原配置。
- `uurelay doctor ip` 显示动态补充的地址和当前下发的 STUN 探测命令，`uurelay doctor --quick` 可查看自动维护状态。
