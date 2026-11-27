# dsh-mobile-replica

本项目是自有 DSH 网关和 iOS 主屏幕 PWA。先阅读 README、docs/REPLICA_SPEC.md 和 docs/MILESTONES.md。

- 实现放在本目录。相邻 dsh-mobile-plugin 是只读行为参照，不修改、不对它执行 Git 操作、不导入其中任何运行时代码。
- 插件 id 为 dsh-mobile-replica，使用宿主 webServer 注册 /m/ 和 /api/m/v1/。本地开发使用独立数据根、profile 和工作目录。局域网 HTTPS 只转发移动接口。
- 桌面模型复用由本地命令显式选择。只读指定模型的端点和对应凭据引用。原桌面 profile、原插件和已有会话保持隔离。
- 当前最小链路是一次性配对、设备撤销、会话创建、加密发送与流式接收。对照原件时验证用户可见的结果、顺序和消息去重。
- 验收用 node --test test/*.test.js、node test/host-e2e.js 及 README 中的 iPhone 真机步骤。区分回环测试模型、真实模型和物理设备验收记录。
