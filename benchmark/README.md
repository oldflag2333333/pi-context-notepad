# Pi 原生 Compact vs. Notepad

用真实 Pi SDK 创建隔离会话。每一对实验使用同一模型、同一问题和完全相同的历史批次。`native` 使用 Pi 内置自动摘要；`notepad` 加载本仓库的扩展，按默认水位预警、激活记事本并裁剪。不向任一组额外提示该用什么工具。两组均不加载本地工具、Skills、项目提示文件、其他扩展或已保存的会话。裁判单独请求，不接收组别或对话历史。

GPT-6.3 Astra：[32K 五组试跑](reports/astra5.md) · [272K 五组长上下文测试](reports/astra272k.md)

## 开始

在仓库根目录运行，推荐 Node 24，下载需要 `curl`。`npm test` 使用本地模拟模型，不需要数据集或账号。

```sh
npm ci
npm run bench:download
npm run bench -- --dry-run
# 以下命令会消耗 Pi 中已登录的模型额度，包括独立裁判的调用
npm run bench -- --dataset pilot --limit 5 --label astra5 --model openai-codex/gpt-6.3-astra
npm run bench:report -- astra5
```

`--dry-run` 只预览选题和批次，不访问模型。`--limit` 的单位是配对问题，每题开两个 Session，而不是两次模型请求。长材料会分为多轮，额外的工具、压缩和判分也会产生请求。首次可先用 `--limit 1`。模型使用 Pi `ModelRuntime` 的凭据和模型目录，不传递密钥给受测 Agent。数据和输出只放在被 Git 忽略的 `benchmark/data/`、`benchmark/results/` 下，分享前请检查轨迹。

| 参数 | 默认 | 含义 |
| --- | --- | --- |
| `--dataset` | `pilot` | `pilot` 和 `long` 各固定 5 题；`lme` / `mab` 从相应数据集选择 |
| `--offset` / `--limit` | 0 / 5 | 从零开始跳过若干题，再取最多 N 题 |
| `--window` / `--batch` | 32768 / 4096 | Pi 会话的模拟窗口和每批历史的 o200k_base 近似 Token 上限 |
| `--max-output` | 4096 | 每次 Agent 调用及原生摘要的输出上限；`model` 使用模型本身上限，仍受 Pi 动态预算约束 |
| `--model` | `openai-codex/gpt-6.3-astra` | 在 Pi 配置的 `provider/model` |
| `--judge` | 同受测模型 | 使用独立请求评判语义题，可指定其他模型 |
| `--mode` | `standard` | 要求记住材料；`natural` 仅要求阅读。两者均要求用 OK 确认每批 |
| `--timeout` | 180 | 每次 `session.prompt()` 的中止计时（秒，包含本轮工具和压缩） |
| `--label` | `pilot` | 运行目录。同一标签用于续跑，切换配置或修改代码请换标签 |
| `--retry-failed` | 关闭 | 重跑已记录为失败的一侧。缺失裁判结果则只补判，不重复注入 |

分片示例：`npm run bench -- --dataset mab --offset 4 --limit 2 --label mab-small`。一对中的两组并行执行。不要同时启动覆盖同一组题号的任务。结果按**题目和实验组**落盘，进程被中断时，尚未存盘的单个 Session 会从头开始。

## 选题与判分

数据版本固定在 [sources.ts](./sources.ts)。不修改源数据，不把答案、`has_answer` 或证据位置交给受测模型。历史按换行优先分批，超长行递归拆分，不丢弃字符；最后一轮才发送问题。

- [LongMemEval-S](https://huggingface.co/datasets/xiaowu0162/longmemeval-cleaned)：500 题，保留历史会话日期、角色和提问日期。参考[官方评估](https://github.com/xiaowu0162/LongMemEval/blob/main/src/evaluation/evaluate_qa.py)区分知识更新、时间容差、偏好、不可回答等规则，独立裁判只输出 YES/NO。
- [MemoryAgentBench](https://huggingface.co/datasets/ai-hyz/MemoryAgentBench)：当前版本四类共 146 行上下文、3671 个 QA。按问题索引、行号、分区顺序交错取题。每道 QA 单独重放全文，避免前一道答案泄露。EventQA 要求命中全部参考事件，冲突消解取词级 F1，RULER 等用归一化 EM，长文本摘要用词级 ROUGE-L，推荐用片名归一化 Recall@10；其中的 LongMemEval 子集用语义裁判。与[原仓库](https://github.com/HUST-AI-HYZ/MemoryAgentBench)的完整提示词、分词或模糊匹配并不完全相同，不作为官方榜单分数。
- `pilot`：LongMemEval 依次取单会话用户事实、多会话推理、知识更新的首个非弃答样本；MAB 取 `eventqa_65536`、`factconsolidation_mh_64k` 首行首题。固定选题便于回归，不是随机抽样。少数样本的证据可能仍在最新上下文中，答对不代表依靠了笔记。

### 272K 长上下文组

`long` 使用固定 MAB 分区行号（从 0 开始），每行只取第 1 题：Conflict Resolution 行 3、Accurate Retrieval 行 1、17、5、Conflict Resolution 行 7。覆盖单跳/多跳事实冲突、RULER、MAB 收录的 LongMemEval 跨会话材料和 EventQA。两道冲突题共享背景材料，非独立样本。请勿把这组与 `pilot` 的得分差异仅归因于窗口大小。

```sh
npm run bench -- --dataset long --limit 5 --window 272000 --batch 12288 --max-output model --timeout 900 --label astra272k --model openai-codex/gpt-6.3-astra
npm run bench:report -- astra272k
```

`firstWarningSaved` 表示第一次预警是否在其后的下一次裁剪前成功落笔（无预警为 null）。`writesBeforeFirstCut` 统计首次裁剪前的所有成功写入，不包括裁剪后补写。

## 实验口径

- `low` 推理强度，单次输出配置上限默认 4096（模型限制更低时从低），SDK 可根据可用窗口再次缩小。两组的目标触发点约为 90%，目标保留量约为 50%。`native` 按窗口比例设置 `reserveTokens` / `keepRecentTokens`，**不是直接沿用 Pi 默认的 16384 / 20000**。`notepad` 还在 80% 处预警。压缩的实际时间点、保留内容及长度由各自实现决定。
- 32K 是 SDK 侧的实验条件，不会改变服务端模型的物理上限。单批输入可能跨越水位，也可能跳过预警。`aboveWindow` 记录模型上报用量超过模拟窗口的回复；`lengthStops`、`toolErrors` 分开统计，不能与服务端实际溢出混为一谈。Pi 的输出预算也受模拟窗口影响。
- `report.md` 汇总两侧均有记录的题，分别给出失败计零和仅已评分结果。对 F1 等指标报告的是分数，不是二元正确率。混合题型均分只作描述。`summary.json` 保留每题计数和模型答案；`meta.json` 记录实验参数。每题目录保存 `question.json`、两组的 `.json` 及原始 Pi 分支 `.jsonl`。可用 `npm run bench:report -- <label>` 从本地轨迹重新统计，无需模型。
- 输入包括未缓存输入、缓存读取和写入；输出包含推理 Token。原生成功摘要的用量计入组内消耗，裁判另计。`steps` 是助手消息数，不含独立摘要。失败但未写入分支的摘要调用可能未计费入表。金额为 Pi 按模型目录价格给出的估算，并非订阅账单。时间为各 Session 耗时之和，不是并发任务总墙钟时间。
- `ops` 统计成功创建、更新、删除、读取和列目录次数。`warningsWithWrite` 仅统计预警后到下一次裁剪前出现成功写入的预警；裁剪后补写不算。实验测量记忆问答，不直接证明长期执行中的目标保持能力。
