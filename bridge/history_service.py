"""对话历史压缩：把超长的早期历史压成简短摘要，保留最近若干轮原文。

全局 Agent 会话的历史策略：
  - 历史消息总字符数超过 _COMPRESS_TRIGGER_CHARS 且条数足够时触发压缩；
  - 保留最近 _KEEP_RECENT 条消息原文，更早的消息连同「已有摘要」一起交给
    模型压缩，产出新的摘要（截断到 _SUMMARY_LIMIT）；
  - 摘要注入系统提示词（"# 早期对话摘要"段），替代被压缩掉的历史；
  - 压缩走主模型单轮非流式调用；失败时返回 None，调用方回退到普通截断
    （不更新摘要、不丢消息），绝不影响主对话。
"""
from __future__ import annotations

from . import llm_service

# 最近保留原文的消息条数
_KEEP_RECENT = 8
# 历史总字符数超过该值才触发压缩（低于阈值不值得多花一轮模型调用）
_COMPRESS_TRIGGER_CHARS = 12000
# 交给压缩模型的早期对话文本上限（超出时丢弃最早的条目，保留较新的）
_COMPRESS_INPUT_CHARS = 20000
# 摘要落盘/注入上限
_SUMMARY_LIMIT = 4000
# 压缩调用超时与温度
_COMPRESS_TIMEOUT = 90.0
_COMPRESS_TEMPERATURE = 0.2

_SYSTEM_PROMPT = (
    "你是对话历史压缩器。把给定的早期对话压缩成简洁摘要，供后续对话作为上下文继续。\n"
    "要求：\n"
    "1. 保留：用户目标与关键指令、重要事实与决定、未完成事项；\n"
    "2. 丢弃：寒暄、失败且未采纳的尝试、重复内容；\n"
    "3. 用中文要点清单输出（每条一行），不超过 800 字，不要寒暄或解释。"
)


def needs_compress(messages: list) -> bool:
    """历史是否需要压缩：条数多于保留窗口 且 总字符数超阈值。"""
    if len(messages) <= _KEEP_RECENT + 1:
        return False
    total = 0
    for m in messages:
        if isinstance(m, dict):
            total += len(str(m.get("content") or ""))
    return total > _COMPRESS_TRIGGER_CHARS


def _old_text(messages: list) -> str:
    """早期消息（去掉最近 _KEEP_RECENT 条）拼成压缩输入，按上限丢最早条目。"""
    old = [m for m in messages[:-_KEEP_RECENT]
           if isinstance(m, dict) and str(m.get("content") or "").strip()]
    if not old:
        return ""
    lines: list[str] = []
    used = 0
    for m in old:
        role = "用户" if m.get("role") == "user" else "助手"
        line = f"{role}：{str(m.get('content') or '').strip()}"
        lines.append(line)
        used += len(line) + 1
    while used > _COMPRESS_INPUT_CHARS and len(lines) > 1:
        dropped = lines.pop(0)
        used -= len(dropped) + 1
    return "\n".join(lines)


def compress(messages: list, prior_summary: str = "",
            model_cfg: dict | None = None) -> dict | None:
    """压缩早期历史，返回 {"summary", "keep"}；不可压缩/失败时返回 None。

    keep 为应保留的原始消息（含 ts/work 等落盘字段），summary 为压缩后的
    完整摘要（已合并传入的已有摘要并截断到上限）。"""
    cfg = model_cfg or {}
    model = str(cfg.get("model") or "")
    base_url = str(cfg.get("base_url") or "")
    if not model or not base_url:
        return None
    old = _old_text(messages)
    if not old:
        return None
    prompt = old
    if str(prior_summary or "").strip():
        prompt = f"[已有摘要]\n{str(prior_summary).strip()}\n\n[待压缩对话]\n{old}"
    result = llm_service.chat(
        prompt,
        system_prompt=_SYSTEM_PROMPT,
        model=model,
        base_url=base_url,
        api_key=str(cfg.get("api_key") or ""),
        temperature=_COMPRESS_TEMPERATURE,
        max_tokens=1200,
        protocol=str(cfg.get("protocol") or "chat_completions"),
        timeout=_COMPRESS_TIMEOUT,
    )
    summary = str(result.get("content") or "").strip()
    if not summary:
        return None
    if len(summary) > _SUMMARY_LIMIT:
        summary = summary[:_SUMMARY_LIMIT]
    return {"summary": summary, "keep": list(messages[-_KEEP_RECENT:])}
