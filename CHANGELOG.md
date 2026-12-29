# 更新记录

## 0.1.2 — 2026-12-29

- 成功的流式 Responses 回复向 Magpie 请求一次额外用户轮次的成员级 hold，满足 Pirten 两轮要求；保持 `stays=turn` 的跨站轮换，不把整段会话钉死在 Pirten

## 0.1.1 — 2026-12-28

- 修复真实 Codex 长会话请求一直 503：预算归档不再复制历史内联图片/媒体字节，改为一行文本占位，3.75 MB 会话压缩到约 400 KB
- 支持 `additional_tools`（固定在请求开头原样保留，不归档）与 `agent_message`（作为子代理消息归档），此前它们会让折叠直接放弃
- 强制折叠后无条件再跑预算裁剪，保证 100 轮 / 250K 重试请求体积单调下降
- 补充真实形态回归：单块 >64 KiB SSE 无损透传、旧图省略、additional_tools / agent_message / 时间变化后的动态 developer

## 0.1.0 — 2026-12-27

- 从 `MYCF711/magpie-plugin-scaffold` 生成独立的 Magpie Pirten 供应商插件，包名为 `magpie-pirten-longrun`，provider id 为 `pirten-longrun`
- 使用 `@ai-sdk/openai` 直走 Responses API，启用 `passthrough` 保留 Codex 原始请求载体
- 支持 API key 登录、静态模型 `gpt-6.3-astra` / `gpt-6.2-sol` 和本地模型列表
- 新增 100 次累计调用、100 轮对话、250K 上下文三类错误的零输出有界重试
- 新增 Codex session/thread/window/turn metadata 完整轮换与并发去重
- 新增无损检查点、工具配对保护、媒体附件保留、170K token 预算和出站脱敏
- 新增独立状态目录、文件权限/符号链接防护、短期锁与原子写入、损坏状态保护
- 新增 SSE 空前置帧零输出判定、普通错误回显防误判、重试前密钥刷新、敏感请求头剥离与尾部稳定 developer 保护
