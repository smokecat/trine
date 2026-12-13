
### Claude 上下文窗口

根据 [@kizenY 的反馈 #11](https://github.com/smokecat/trine/issues/11)，上下文百分比优先按 SDK 的 rawMaxTokens 计算，缺失时沿用 maxTokens。模型名带 [1m] 时按至少一百万 token 估算。较小的自动压缩窗口单独显示在提示中，仍触发颜色预警。旧版客户端只显示主百分比。此处不调整引擎压缩策略。
