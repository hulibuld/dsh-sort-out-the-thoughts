# dsh-sort-out-the-thoughts

[DeepSeek Harness (DSH)](https://github.com/deepseek-ai/deepseek-harness) 思维梳理插件（v0.5.0）。

对话输入框旁提供一个「梳理思路」开关，按 **「1 扩知识面 → 2 增深度 → 3 梳理清晰」** 三段节奏把模糊想法推进成结构化文稿；右侧悬浮「随想记录本」随时记碎灵感、一键开梳，支持快捷隐藏与撤销恢复。

## 核心能力

- **三段式梳理流程**
  1. **扩知识面**：换视角、补反例、跨领域类比与利益相关方扫描，把单点直觉摊成信息网。
  2. **增深度**：生成带证据的批判 → 自审五问过滤 → 反对者子代理辩论裁决，只呈现确实成立或无定论的批判。
  3. **梳理清晰**：按体裁（文章 / 演讲稿 / 自媒体文稿 / 其他）结论先行、MECE 分组，产出带层级的成稿与待解问题清单。
- **阶段机检与自主推进**：每段内置机械可判的产物检查（`gate`），缺项明确提示，由用户决定补齐或强制推进；对话中说「进入下一段」也会做自然语言意图识别（避免否定句/疑问句误触发）。
- **4 个精简方法 Skill**：随包提供 `sort-out-thoughts` 总控及 3 个阶段技能（`sot-phase1-expand` / `sot-phase2-critique` / `sot-phase3-structure`），按阶段自适应注入提示词。
- **随想记录本悬浮球**：随时速记碎片想法（支持 `#标签`、星标、搜索、按日/星标分组、多条合并、行内输入切入角度一键开梳）。
- **悬浮球快捷隐藏**：
  - 展开笔记本顶栏点击「隐藏」按钮，或右键悬浮球选择「隐藏悬浮球」。
  - 隐藏后右下角弹出 4 秒可撤销提示条；之后也可随时在 **设置 → Thoughts Center** 切换显示/隐藏。
- **Thoughts Center 思路库**：在 DSH 设置面板按体裁检索思路、查看三段产物与辩论结论、一键「继续梳理」回到对话，或导出为干净的 Markdown。

## 数据存储

全部本地持久化在 `<DSH_HOME>/plugin-data/dsh-sort-out-the-thoughts/`（默认 `~/.dsh/plugin-data/dsh-sort-out-the-thoughts/`），不依赖外部服务：

- `thoughts.json`：思路正文、三段结论、知识增量、批判与辩论日志、演化记录
- `mode.json`：开启梳理模式的会话列表
- `sparks.json`：随想记录本条目
- `prefs.json`：界面偏好（如 `dockHidden`）

## 本地开发与校验

```bash
npm run check   # 语法检查（index.js / client.js / lib/store.js / lib/routes.js）
npm test        # 运行端到端与边界回归测试（node 测试-回归.mjs）
```

## 已知问题与历史记录

- 已知问题与修复记录见 [docs/FIXES.md](docs/FIXES.md)。
- 许可协议见根目录 [LICENSE](LICENSE)。
