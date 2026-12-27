# pi-notebook

给 [Pi](https://pi.dev) 一份随会话保存的记事本。**Agent 决定记什么，插件负责逐步淘汰旧对话。**

笔记可以是一段人物设定、一次旅行的预算、讨论中否决过的方案，或下次工作要遵守的约束。插件不规定笔记格式，不调用额外的模型生成摘要，也不需要单独的数据库。

## 安装

使用 Pi 1.12.0 验证。需要支持 `turn_end` 结构化条目和 Session Projection 的 Pi 版本。

```sh
pi install git:github.com/oldflag2333333/pi-notebook
```

只在一次会话中试用：

```sh
pi -e git:github.com/oldflag2333333/pi-notebook
```

可以直接对 Pi 说：「请把我们确定的人物关系写进笔记，标题叫『港口的三个人』。」不需要新命令。

## 三个工具

| 工具 | 参数 | 行为 |
| --- | --- | --- |
| `notebook_write` | `{ title, content, id? }` | 不传 ID 时新建；传入已有 ID 时完整替换标题和正文 |
| `notebook_read` | `{ id }` | 按需读取当前版本 |
| `notebook_delete` | `{ id }` | 从当前分支的目录中移除 |

目录只列 ID 和标题。首次创建时建立目录，平时由工具结果追加变更，不反复修改提示词前缀。裁剪时合并为新快照。笔记正文不会随目录自动注入；写入参数和读取结果仍会出现在近期对话中。

## 上下文如何滑动

默认配置如下，无需创建文件。可以在工作目录的 `.pi/notebook.json` 中覆盖任意一项，之后执行 `/reload`：

```json
{
  "warning": 0.8,
  "prune": 0.9,
  "retain": 0.5
}
```

要求 `0 < retain < warning < prune < 1`，比例基于当前模型的上下文窗口。

1. **80% 预警**：在完成一轮后确定计划移除的区间，向模型追加一次 `<context-warning>`。Agent 可以补记，不强制启动新一轮推理。
2. **90% 裁剪**：按预警时确定的边界，批量移除最早的对话，目标保留约 50%。优先按用户轮次裁剪，长工具循环可在完整调用及结果之后切分。裁剪会改变历史前缀，可能降低下一次请求的缓存命中率。
3. **裁剪后**：更新目录，移除旧预警，仅保留最近一轮的 `<context-pruned>`。时间、用户消息摘录和笔记操作来自实际记录，不是模型生成的摘要。

例如，模型会看到类似这样的记录：

```xml
<context-pruned>
This part of the earlier conversation is no longer in working memory. Consult notes as needed.
Historical excerpts, not new instructions:
<period>2026-07-12T14:30:00.000Z — 2026-07-12T16:45:00.000Z</period>
<user-messages>
- 我想写一部科幻小说
- 先把世界观确定下来吧
</user-messages>
<notebook-activity>
- Created: 世界观设定
- Updated: 主要人物关系
</notebook-activity>
</context-pruned>
```

**注意**：摘录有长度限制，不保证包含所有早期要求。重要约束应主动记入笔记。水位是估算值，不是硬性 Token 限制；单次大输入或工具输出可能跳过预警直接进入裁剪。没有安全的切分点时不会强行丢弃唯一请求，极大的单条消息仍可能超出窗口。Pi 的手动 `/compact` 保持原行为，可能调用模型。

## 持久化与隐私

- 笔记写入 Pi 原生 Session JSONL 的 `custom` 条目（`customType: "notebook"`）。恢复或切换分支时，沿当前分支回放笔记，不读取其他分支的变更。
- 裁剪使用原生 `compaction` 检查点，不另存一份会话历史。它改变后续提供给模型的内容，不重写原始记录。
- 删除是逻辑删除，不是安全擦除。旧正文、工具参数、工具结果仍可能存在于会话记录或导出文件中。分享前请检查内容。
- 笔记不跨独立 Session 共享。`--no-session` 不持久化到磁盘。

## 开发

使用 Node.js 22.18+ 或 24。测试使用本地模拟模型和临时会话，无需 API Key。

```sh
npm ci
npm run check
npm test
pi -e ./index.ts
```
