"""通用最小状态机内核：零第三方依赖，不导入业务 / 网络 / 文件模块。

提供声明式节点、条件边、状态更新归约、单入口顺序驱动、END 终止出口、
循环保护与轻量 trace，供 run_agent 四阶段状态机与单测使用。

状态约定：
  - 状态可为普通对象（setattr 读写属性）或 dict（按键读写）；
  - 节点返回 patch（dict，可为 None 视为空 patch），默认浅覆盖字段值；
    字段注册 reducer 时调用 reducer(current, new) 合并；
  - patch 中的 "__next__" 覆盖下一节点，"__reason__" 写入 trace.reason，
    这两个控制键不会合并进状态。
"""
from __future__ import annotations

import time
from types import MappingProxyType
from typing import Any, Callable, Mapping

# 终止出口标识（不是已注册节点，命中后结束驱动循环）
END = "__end__"

# 状态更新：待合并到当前状态的部分字段
StateUpdate = dict[str, Any]

# 节点处理函数：读取当前状态，返回 StateUpdate（None 视为空 patch）
NodeHandler = Callable[[Any], StateUpdate]

# 控制键：不得合并进状态
_NEXT_KEY = "__next__"
_REASON_KEY = "__reason__"
_CONTROL_KEYS = frozenset({_NEXT_KEY, _REASON_KEY})


class StateLoopError(RuntimeError):
    """状态机转换次数超过 max_transitions（防御路由配置错误导致的死循环）。"""

    code = "NODE_AGENT_STATE_LOOP"

    def __init__(self, message: str | None = None):
        super().__init__(message or "状态机转换次数超过上限，疑似存在死循环")


def append_list(old: Any, new: Any) -> list:
    """列表追加 reducer：优先原地 extend（保留 _NotifyingList 等子类语义），不深拷贝大对象。"""
    if new is None:
        return old if old is not None else []
    if old is None:
        return list(new) if isinstance(new, (list, tuple)) else [new]
    if isinstance(old, list):
        if isinstance(new, (list, tuple)):
            old.extend(new)
        else:
            old.append(new)
        return old
    return old + new


def merge_dict(old: Any, new: Any) -> dict:
    """字典合并 reducer：原地更新，嵌套 dict 递归合并，不深拷贝大对象。"""
    if new is None:
        return old if old is not None else {}
    if old is None:
        return dict(new)
    if not isinstance(old, dict) or not isinstance(new, dict):
        return new
    for key, value in new.items():
        current = old.get(key)
        if isinstance(current, dict) and isinstance(value, dict):
            merge_dict(current, value)
        else:
            old[key] = value
    return old


def _read_round(state: Any) -> Any:
    """读取状态上的轮次：优先 round_no，其次 round，缺失返回 None。"""
    if isinstance(state, dict):
        if "round_no" in state:
            return state["round_no"]
        return state.get("round")
    for attr in ("round_no", "round"):
        if hasattr(state, attr):
            return getattr(state, attr)
    return None


def _apply_patch(
    state: Any,
    patch: Mapping[str, Any],
    reducers: Mapping[str, Callable[[Any, Any], Any]],
) -> None:
    """把 patch 合并进状态：默认浅覆盖，字段有 reducer 时走 reducer；控制键跳过。"""
    is_dict = isinstance(state, dict)
    for field, value in patch.items():
        if field in _CONTROL_KEYS:
            continue
        reducer = reducers.get(field)
        if is_dict:
            current = state.get(field)
            state[field] = reducer(current, value) if reducer is not None else value
        else:
            current = getattr(state, field, None)
            setattr(state, field, reducer(current, value) if reducer is not None else value)


class StateGraph:
    """声明式状态机图定义：注册节点、静态/条件边、入口点，compile 后得到只读执行器。"""

    def __init__(
        self,
        reducers: Mapping[str, Callable[[Any, Any], Any]] | None = None,
    ):
        self._reducers: dict[str, Callable[[Any, Any], Any]] = {}
        if reducers:
            for field, reducer in reducers.items():
                if not callable(reducer):
                    raise TypeError(f"reducer 必须可调用：{field}")
                self._reducers[field] = reducer
        self._nodes: dict[str, NodeHandler] = {}
        self._static_edges: dict[str, str] = {}
        self._conditional_edges: dict[
            str, tuple[Callable[[Any], Any], dict[str, str] | None]
        ] = {}
        self._entry_point: str | None = None

    def add_node(self, name: str, handler: NodeHandler) -> "StateGraph":
        if not isinstance(name, str) or not name:
            raise ValueError("节点名必须为非空字符串")
        if name == END:
            raise ValueError(f"节点名不能使用保留终止名：{END}")
        if not callable(handler):
            raise TypeError(f"节点处理函数必须可调用：{name}")
        if name in self._nodes:
            raise ValueError(f"节点重复注册：{name}")
        self._nodes[name] = handler
        return self

    def add_edge(self, source: str, target: str) -> "StateGraph":
        if source in self._static_edges:
            raise ValueError(f"重复的静态边：{source} -> {self._static_edges[source]}")
        self._static_edges[source] = target
        return self

    def add_conditional_edges(
        self,
        source: str,
        router: Callable[[Any], str],
        mapping: dict[str, str] | None = None,
    ) -> "StateGraph":
        if not callable(router):
            raise TypeError(f"路由函数必须可调用：{source}")
        if source in self._conditional_edges:
            raise ValueError(f"重复的条件边：{source}")
        self._conditional_edges[source] = (
            router,
            dict(mapping) if mapping is not None else None,
        )
        return self

    def set_entry_point(self, name: str) -> "StateGraph":
        self._entry_point = name
        return self

    def compile(self, *, max_transitions: int = 256) -> "CompiledGraph":
        """校验图配置并返回只读 CompiledGraph；配置非法时抛 ValueError。"""
        if (
            not isinstance(max_transitions, int)
            or isinstance(max_transitions, bool)
            or max_transitions < 1
        ):
            raise ValueError("max_transitions 必须为正整数")
        # 冲突优先校验：同一 source 不能同时配置静态边与条件边
        conflict = set(self._static_edges) & set(self._conditional_edges)
        if conflict:
            raise ValueError(
                f"同一节点同时配置静态边与条件边：{', '.join(sorted(conflict))}"
            )
        if not self._entry_point:
            raise ValueError("未设置 entry point")
        if self._entry_point not in self._nodes:
            raise ValueError(f"entry point 未注册：{self._entry_point}")
        # 静态边校验：起点必须是已注册节点，目标必须是已注册节点或 END
        for source, target in self._static_edges.items():
            if source not in self._nodes:
                raise ValueError(f"静态边起点未注册：{source}")
            if target != END and target not in self._nodes:
                raise ValueError(f"静态边目标未注册：{source} -> {target}")
        # 条件边校验：起点与 mapping 目标必须合法（未声明 mapping 时路由结果运行时校验）
        for source, (_router, mapping) in self._conditional_edges.items():
            if source not in self._nodes:
                raise ValueError(f"条件边起点未注册：{source}")
            if mapping is not None:
                for key, target in mapping.items():
                    if target != END and target not in self._nodes:
                        raise ValueError(
                            f"条件边映射目标未注册：{source} [{key}] -> {target}"
                        )
        # 每个已注册节点都必须声明出边（END 为终止出口，无需声明）
        for name in self._nodes:
            if name not in self._static_edges and name not in self._conditional_edges:
                raise ValueError(f"节点缺少出边：{name}")
        return CompiledGraph(
            nodes=dict(self._nodes),
            static_edges=dict(self._static_edges),
            conditional_edges=dict(self._conditional_edges),
            entry_point=self._entry_point,
            reducers=dict(self._reducers),
            max_transitions=max_transitions,
        )


class CompiledGraph:
    """编译后的只读状态机：不持有运行时可变状态，可多线程共享并发 invoke。"""

    __slots__ = (
        "_nodes",
        "_static_edges",
        "_conditional_edges",
        "_entry_point",
        "_reducers",
        "_max_transitions",
    )

    def __init__(
        self,
        *,
        nodes: dict[str, NodeHandler],
        static_edges: dict[str, str],
        conditional_edges: dict[str, tuple[Callable[[Any], Any], dict[str, str] | None]],
        entry_point: str,
        reducers: dict[str, Callable[[Any, Any], Any]],
        max_transitions: int,
    ):
        self._nodes = MappingProxyType(dict(nodes))
        self._static_edges = MappingProxyType(dict(static_edges))
        self._conditional_edges = MappingProxyType(dict(conditional_edges))
        self._entry_point = entry_point
        self._reducers = MappingProxyType(dict(reducers))
        self._max_transitions = max_transitions

    @property
    def nodes(self) -> Mapping[str, NodeHandler]:
        return self._nodes

    @property
    def entry_point(self) -> str:
        return self._entry_point

    @property
    def max_transitions(self) -> int:
        return self._max_transitions

    def _validate_target(self, target: Any, source_desc: str) -> str:
        if not isinstance(target, str):
            raise ValueError(f"{source_desc} 必须为字符串节点名：{target!r}")
        if target != END and target not in self._nodes:
            raise ValueError(f"{source_desc} 指向未注册节点：{target!r}")
        return target

    def invoke(
        self,
        state: Any,
        *,
        state_observer: Callable[[dict], None] | None = None,
        collect_trace: bool = True,
    ) -> tuple[Any, list[dict]]:
        """单线程顺序执行状态机，返回 (最终状态, trace)；节点异常原样向上抛出。

        collect_trace=False 且未传 state_observer 时不构造 trace 记录、不返回 trace
        （默认路径零记录分配）；传了 state_observer 时仍构造记录回调但不累积。
        每次调用仅使用局部循环变量，不写共享状态，可被多线程并发调用。
        """
        if state_observer is not None and not callable(state_observer):
            raise TypeError("state_observer 必须可调用")
        current = self._entry_point
        trace: list[dict] = []
        transitions = 0
        while current != END:
            if transitions >= self._max_transitions:
                raise StateLoopError(
                    f"状态机转换次数超过上限 {self._max_transitions}（当前节点：{current}）"
                )
            handler = self._nodes[current]
            # 既不需要累积 trace 也没有观测回调时，跳过记录构造与计时
            record_needed = collect_trace or state_observer is not None
            if record_needed:
                started_at = time.monotonic()
                # round 取执行该阶段时的轮次（节点自身修改 round_no 不影响本条记录）
                round_no = _read_round(state)
            patch = handler(state)
            if patch is None:
                patch = {}
            elif not isinstance(patch, dict):
                raise TypeError(f"节点返回值必须为 dict 或 None：{current}")
            next_override = patch.get(_NEXT_KEY)
            reason = patch.get(_REASON_KEY)
            _apply_patch(state, patch, self._reducers)
            # 边解析：__next__ 覆盖 > 条件边 > 静态边
            if next_override is not None:
                nxt = self._validate_target(next_override, f"节点 {current} 的 __next__")
            elif current in self._conditional_edges:
                router, mapping = self._conditional_edges[current]
                raw = router(state)
                if mapping is not None:
                    if raw not in mapping:
                        raise ValueError(
                            f"条件路由结果未在 mapping 中声明：{current} -> {raw!r}"
                        )
                    nxt = mapping[raw]
                else:
                    nxt = raw
                nxt = self._validate_target(nxt, f"节点 {current} 的路由结果")
            else:
                nxt = self._static_edges[current]
            if record_needed:
                duration_ms = round((time.monotonic() - started_at) * 1000, 2)
                record = {
                    "seq": transitions + 1,
                    "state": current,
                    "round": round_no,
                    "started_at": started_at,
                    "duration_ms": duration_ms,
                    "next": nxt,
                    "reason": reason,
                }
                if collect_trace:
                    trace.append(record)
                if state_observer is not None:
                    try:
                        state_observer(record)
                    except Exception:
                        # 观测回调异常吞掉，不影响状态机执行
                        pass
            transitions += 1
            current = nxt
        return state, trace
