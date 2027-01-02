"""通用状态机内核单测：节点/条件边/reducer/循环保护/trace/观测/并发/静态独立性。"""
from __future__ import annotations

import ast
import threading
from dataclasses import dataclass, field
from pathlib import Path

import pytest

from bridge import agent_state_machine as sm
from bridge.agent_state_machine import (
    END,
    CompiledGraph,
    StateGraph,
    StateLoopError,
    append_list,
    merge_dict,
)


# ---------- 1. 顺序节点 + END + entry point ----------


def test_sequential_nodes_to_end():
    graph = StateGraph()
    graph.add_node("a", lambda s: {"value": s["value"] + 1, "order": s["order"] + "a"})
    graph.add_node("b", lambda s: {"value": s["value"] * 10, "order": s["order"] + "b"})
    graph.add_edge("a", "b").add_edge("b", END).set_entry_point("a")

    compiled = graph.compile()
    assert isinstance(compiled, CompiledGraph)
    state = {"value": 1, "order": ""}
    final_state, trace = compiled.invoke(state)

    assert final_state is state
    assert final_state == {"value": 20, "order": "ab"}
    assert [r["state"] for r in trace] == ["a", "b"]
    assert [r["next"] for r in trace] == ["b", END]
    assert [r["seq"] for r in trace] == [1, 2]


# ---------- 2. 条件边路由 + mapping + 多轮循环直至 END ----------


def test_conditional_routing_mapping_and_loop():
    @dataclass
    class LoopState:
        round_no: int = 1
        max_rounds: int = 3
        seen: list = field(default_factory=list)

    def work(state: LoopState) -> dict:
        current = state.round_no
        state.seen.append(current)
        return {
            "round_no": current + 1,
            "__reason__": "again" if current < state.max_rounds else "done",
        }

    def route(state: LoopState) -> str:
        return "again" if state.round_no <= state.max_rounds else "done"

    graph = StateGraph()
    graph.add_node("work", work)
    graph.add_conditional_edges("work", route, mapping={"again": "work", "done": END})
    graph.set_entry_point("work")

    final_state, trace = graph.compile().invoke(LoopState())

    assert final_state.seen == [1, 2, 3]
    assert final_state.round_no == 4
    assert [r["state"] for r in trace] == ["work", "work", "work"]
    assert [r["next"] for r in trace] == ["work", "work", END]
    assert [r["round"] for r in trace] == [1, 2, 3]
    assert [r["reason"] for r in trace] == ["again", "again", "done"]


def test_conditional_router_without_mapping():
    graph = StateGraph()
    graph.add_node("start", lambda s: {"go": False})
    graph.add_node("next", lambda s: {"done": True})
    graph.add_conditional_edges("start", lambda s: "next" if not s["go"] else END)
    graph.add_edge("next", END).set_entry_point("start")

    final_state, trace = graph.compile().invoke({})
    assert final_state["done"] is True
    assert [r["state"] for r in trace] == ["start", "next"]
    assert [r["next"] for r in trace] == ["next", END]


# ---------- 3. patch 浅覆盖 + reducer ----------


def test_default_patch_shallow_overwrite_without_deepcopy():
    payload = {"nested": [1, 2, 3]}

    def handler(state):
        return {"payload": payload, "extra": 1}

    graph = StateGraph()
    graph.add_node("n", handler).add_edge("n", END).set_entry_point("n")

    state = {"payload": {"old": True}, "count": 1}
    final_state, _ = graph.compile().invoke(state)

    assert final_state is state
    assert final_state["payload"] is payload  # 浅覆盖，不做深拷贝
    assert final_state["extra"] == 1  # dict 状态允许新增键
    assert final_state["count"] == 1


def test_patch_creates_missing_object_attribute():
    class ObjState:
        pass

    graph = StateGraph()
    graph.add_node("n", lambda s: {"added": 1})
    graph.add_edge("n", END).set_entry_point("n")

    obj = ObjState()
    final_state, _ = graph.compile().invoke(obj)
    assert final_state is obj
    assert final_state.added == 1


def test_append_list_extend_in_place():
    old = [1, 2]
    result = append_list(old, [3, 4])
    assert result is old
    assert result == [1, 2, 3, 4]

    assert append_list(None, [1, 2]) == [1, 2]
    assert append_list([1], None) == [1]
    assert append_list(None, 5) == [5]
    assert append_list((1,), (2,)) == (1, 2)


def test_merge_dict_deep_merge_in_place():
    old = {"a": 1, "nested": {"x": 1, "y": 2}, "keep": True}
    new = {"b": 2, "nested": {"y": 20, "z": 30}}
    result = merge_dict(old, new)
    assert result is old
    assert result == {
        "a": 1,
        "b": 2,
        "nested": {"x": 1, "y": 20, "z": 30},
        "keep": True,
    }

    assert merge_dict(None, {"k": [1]}) == {"k": [1]}
    assert merge_dict({"k": 1}, None) == {"k": 1}


def test_reducers_in_graph_keep_object_identity():
    @dataclass
    class State:
        items: list = field(default_factory=list)
        meta: dict = field(default_factory=dict)
        last: str = ""

    def node1(state: State) -> dict:
        return {"items": ["a"], "meta": {"nested": {"x": 1}}, "last": "n1"}

    def node2(state: State) -> dict:
        return {"items": ["b"], "meta": {"nested": {"y": 2}, "top": 1}, "last": "n2"}

    graph = StateGraph(reducers={"items": append_list, "meta": merge_dict})
    graph.add_node("n1", node1).add_node("n2", node2)
    graph.add_edge("n1", "n2").add_edge("n2", END).set_entry_point("n1")

    state = State(items=["init"], meta={"base": True})
    items_ref, meta_ref = state.items, state.meta
    final_state, _ = graph.compile().invoke(state)

    assert final_state is state
    assert final_state.items is items_ref
    assert final_state.items == ["init", "a", "b"]
    assert final_state.meta is meta_ref
    assert final_state.meta == {"base": True, "nested": {"x": 1, "y": 2}, "top": 1}
    assert final_state.last == "n2"


# ---------- 4. 节点异常原样透传 ----------


class _BoomError(Exception):
    pass


def test_node_exception_propagates_unchanged():
    boom = _BoomError("节点炸了")

    def fail(state):
        raise boom

    graph = StateGraph()
    graph.add_node("fail", fail).add_edge("fail", END).set_entry_point("fail")

    with pytest.raises(_BoomError) as exc_info:
        graph.compile().invoke({})
    assert exc_info.value is boom


# ---------- 5. max_transitions 循环保护 ----------


def test_max_transitions_raises_state_loop_error():
    graph = StateGraph()
    graph.add_node("spin", lambda s: {"count": s.get("count", 0) + 1})
    graph.add_conditional_edges("spin", lambda s: "spin")
    graph.set_entry_point("spin")

    with pytest.raises(StateLoopError) as exc_info:
        graph.compile(max_transitions=5).invoke({})
    err = exc_info.value
    assert isinstance(err, RuntimeError)
    assert err.code == "NODE_AGENT_STATE_LOOP"
    assert "5" in str(err)


def test_next_override_and_max_transitions_boundary():
    def step(state):
        n = state.get("n", 0) + 1
        return {"n": n, "__next__": END if n >= 3 else "step"}

    graph = StateGraph()
    graph.add_node("step", step).add_edge("step", END).set_entry_point("step")

    final_state, trace = graph.compile(max_transitions=3).invoke({})
    assert final_state["n"] == 3
    assert "__next__" not in final_state
    assert len(trace) == 3
    assert [r["next"] for r in trace] == ["step", "step", END]

    with pytest.raises(StateLoopError):
        graph.compile(max_transitions=2).invoke({})


# ---------- 6. state_observer 与 trace 字段 ----------


def test_state_observer_and_trace_fields():
    @dataclass
    class State:
        round_no: int = 1
        visited: list = field(default_factory=list)

    def first(state: State) -> dict:
        state.visited.append("first")
        return {"__reason__": "go_second"}

    def second(state: State) -> None:
        state.visited.append("second")
        return None  # 返回 None 视为空 patch

    graph = StateGraph()
    graph.add_node("first", first).add_node("second", second)
    graph.add_edge("first", "second").add_edge("second", END).set_entry_point("first")

    observed = []
    final_state, trace = graph.compile().invoke(State(), state_observer=observed.append)

    assert final_state.visited == ["first", "second"]
    assert not hasattr(final_state, "__reason__")
    assert observed == trace
    assert len(trace) == 2
    expected = [
        {"seq": 1, "state": "first", "round": 1, "next": "second", "reason": "go_second"},
        {"seq": 2, "state": "second", "round": 1, "next": END, "reason": None},
    ]
    for record, exp in zip(trace, expected):
        assert set(record) == {
            "seq",
            "state",
            "round",
            "started_at",
            "duration_ms",
            "next",
            "reason",
        }
        for key, value in exp.items():
            assert record[key] == value
        assert isinstance(record["started_at"], float)
        assert isinstance(record["duration_ms"], (int, float))
        assert round(record["duration_ms"], 2) == record["duration_ms"]
    assert trace[0]["started_at"] <= trace[1]["started_at"]


def test_state_observer_exception_is_swallowed():
    calls = []

    def observer(record):
        calls.append(record["seq"])
        raise RuntimeError("observer 坏了")

    graph = StateGraph()
    graph.add_node("a", lambda s: {"v": 1}).add_node("b", lambda s: {"v": 2})
    graph.add_edge("a", "b").add_edge("b", END).set_entry_point("a")

    final_state, trace = graph.compile().invoke({}, state_observer=observer)
    assert final_state["v"] == 2
    assert calls == [1, 2]
    assert len(trace) == 2


def test_trace_round_fallbacks():
    graph = StateGraph()
    graph.add_node("only", lambda s: None).add_edge("only", END).set_entry_point("only")
    compiled = graph.compile()

    _, trace = compiled.invoke({"round": 7})
    assert trace[0]["round"] == 7

    _, trace = compiled.invoke({"round_no": 3, "round": 7})
    assert trace[0]["round"] == 3

    _, trace = compiled.invoke({})
    assert trace[0]["round"] is None

    class Empty:
        pass

    _, trace = compiled.invoke(Empty())
    assert trace[0]["round"] is None


def test_collect_trace_false_skips_trace_without_observer():
    """collect_trace=False 且无 observer：不构造记录、返回空 trace，执行结果不变。"""
    graph = StateGraph()
    graph.add_node("a", lambda s: {"v": 1}).add_node("b", lambda s: {"v": 2})
    graph.add_edge("a", "b").add_edge("b", END).set_entry_point("a")
    compiled = graph.compile()

    state = {}
    final_state, trace = compiled.invoke(state, collect_trace=False)
    assert final_state is state
    assert final_state["v"] == 2
    assert trace == []


def test_collect_trace_false_observer_still_receives_records():
    """collect_trace=False 但传了 observer：仍构造记录回调，但不累积到返回 trace。"""
    graph = StateGraph()
    graph.add_node("a", lambda s: {"v": 1}).add_node("b", lambda s: {"v": 2})
    graph.add_edge("a", "b").add_edge("b", END).set_entry_point("a")
    compiled = graph.compile()

    observed: list = []
    final_state, trace = compiled.invoke(
        {"round_no": 4}, state_observer=observed.append, collect_trace=False)

    assert final_state["v"] == 2
    assert trace == []
    assert [r["seq"] for r in observed] == [1, 2]
    assert [r["state"] for r in observed] == ["a", "b"]
    assert [r["next"] for r in observed] == ["b", END]
    assert [r["round"] for r in observed] == [4, 4]
    for record in observed:
        assert set(record) == {
            "seq",
            "state",
            "round",
            "started_at",
            "duration_ms",
            "next",
            "reason",
        }

    # 默认 collect_trace=True 行为不变：trace 与 observer 记录一致
    observed_full: list = []
    _, trace_full = compiled.invoke({}, state_observer=observed_full.append)
    assert observed_full == trace_full
    assert [r["state"] for r in trace_full] == ["a", "b"]


# ---------- 7. 多线程并发 invoke 状态不串扰 ----------


def test_concurrent_invoke_isolated():
    graph = StateGraph(reducers={"log": append_list})
    graph.add_node(
        "step", lambda s: {"log": [s["id"]], "count": s.get("count", 0) + 1}
    )
    graph.add_conditional_edges(
        "step", lambda s: "step" if s["count"] < 4 else END
    )
    graph.set_entry_point("step")
    compiled = graph.compile()

    worker_count = 8
    barrier = threading.Barrier(worker_count)
    results = [None] * worker_count
    errors = []

    def worker(index: int) -> None:
        try:
            barrier.wait()
            results[index] = compiled.invoke({"id": index, "count": 0, "log": []})
        except Exception as exc:  # pragma: no cover - 失败时透出
            errors.append(exc)

    threads = [threading.Thread(target=worker, args=(i,)) for i in range(worker_count)]
    for thread in threads:
        thread.start()
    for thread in threads:
        thread.join()

    assert not errors
    for index, (final_state, trace) in enumerate(results):
        assert final_state["id"] == index
        assert final_state["count"] == 4
        assert final_state["log"] == [index] * 4
        assert [r["seq"] for r in trace] == [1, 2, 3, 4]
        assert all(r["state"] == "step" for r in trace)
        assert all(r["next"] == ("step" if seq < 4 else END) for seq, r in enumerate(trace, 1))


# ---------- 8. 静态 import 检查：不依赖业务 / 网络 / 文件模块 ----------


def test_kernel_has_no_business_or_third_party_imports():
    source = Path(sm.__file__).read_text(encoding="utf-8")
    tree = ast.parse(source)
    imported: set[str] = set()
    for node in ast.walk(tree):
        if isinstance(node, ast.Import):
            for alias in node.names:
                imported.add(alias.name.split(".")[0])
        elif isinstance(node, ast.ImportFrom) and node.module:
            imported.add(node.module.split(".")[0])

    assert imported <= {"__future__", "time", "types", "typing"}
    assert not any(
        "agent_service" in name or "llm_service" in name for name in imported
    )
    assert not hasattr(sm, "agent_service")
    assert not hasattr(sm, "llm_service")


# ---------- 9. compile 校验 ----------


def test_compile_requires_registered_entry_point():
    graph = StateGraph()
    graph.add_node("a", lambda s: None).add_edge("a", END)

    with pytest.raises(ValueError, match="entry"):
        graph.compile()

    graph.set_entry_point("missing")
    with pytest.raises(ValueError, match="entry"):
        graph.compile()


def test_compile_rejects_node_without_outgoing_edge():
    graph = StateGraph()
    graph.add_node("a", lambda s: None).add_node("b", lambda s: None)
    graph.add_edge("a", "b").set_entry_point("a")

    with pytest.raises(ValueError, match="出边"):
        graph.compile()


def test_compile_rejects_unregistered_edge_endpoints():
    graph = StateGraph()
    graph.add_node("a", lambda s: None).add_edge("a", "ghost").set_entry_point("a")
    with pytest.raises(ValueError, match="未注册"):
        graph.compile()

    graph2 = StateGraph()
    graph2.add_node("a", lambda s: None).add_edge("ghost", "a").set_entry_point("a")
    with pytest.raises(ValueError, match="未注册"):
        graph2.compile()

    graph3 = StateGraph()
    graph3.add_node("a", lambda s: None)
    graph3.add_conditional_edges("a", lambda s: "x", mapping={"x": "ghost"})
    graph3.set_entry_point("a")
    with pytest.raises(ValueError, match="未注册"):
        graph3.compile()


def test_compile_rejects_static_and_conditional_conflict_with_priority():
    graph = StateGraph()
    graph.add_node("a", lambda s: None).add_node("b", lambda s: None)
    graph.add_edge("a", "b")
    graph.add_conditional_edges("a", lambda s: END)
    graph.add_edge("b", END).set_entry_point("a")
    with pytest.raises(ValueError, match="静态边与条件边"):
        graph.compile()

    # 冲突优先于 entry point 缺失校验
    graph2 = StateGraph()
    graph2.add_node("a", lambda s: None)
    graph2.add_edge("a", END)
    graph2.add_conditional_edges("a", lambda s: END)
    with pytest.raises(ValueError, match="静态边与条件边"):
        graph2.compile()


def test_compile_rejects_invalid_max_transitions():
    graph = StateGraph()
    graph.add_node("a", lambda s: None).add_edge("a", END).set_entry_point("a")
    with pytest.raises(ValueError):
        graph.compile(max_transitions=0)
    with pytest.raises(ValueError):
        graph.compile(max_transitions=-1)


def test_registration_validation():
    graph = StateGraph()
    with pytest.raises(ValueError):
        graph.add_node(END, lambda s: None)
    with pytest.raises(ValueError):
        graph.add_node("", lambda s: None)
    with pytest.raises(TypeError):
        graph.add_node("a", "not-callable")

    graph.add_node("a", lambda s: None)
    with pytest.raises(ValueError):
        graph.add_node("a", lambda s: None)

    graph.add_edge("a", END)
    with pytest.raises(ValueError):
        graph.add_edge("a", END)

    graph.add_conditional_edges("b", lambda s: END)
    with pytest.raises(ValueError):
        graph.add_conditional_edges("b", lambda s: END)
    with pytest.raises(TypeError):
        graph.add_conditional_edges("c", "not-callable")


def test_runtime_invalid_targets_raise():
    graph = StateGraph()
    graph.add_node("a", lambda s: None)
    graph.add_conditional_edges("a", lambda s: "ghost")
    graph.set_entry_point("a")
    with pytest.raises(ValueError, match="未注册"):
        graph.compile().invoke({})

    graph2 = StateGraph()
    graph2.add_node("a", lambda s: None)
    graph2.add_conditional_edges("a", lambda s: "weird", mapping={"ok": END})
    graph2.set_entry_point("a")
    with pytest.raises(ValueError, match="mapping"):
        graph2.compile().invoke({})

    graph3 = StateGraph()
    graph3.add_node("a", lambda s: {"__next__": "ghost"}).add_edge("a", END)
    graph3.set_entry_point("a")
    with pytest.raises(ValueError, match="未注册"):
        graph3.compile().invoke({})


def test_handler_must_return_dict_or_none():
    graph = StateGraph()
    graph.add_node("a", lambda s: 123).add_edge("a", END).set_entry_point("a")
    with pytest.raises(TypeError):
        graph.compile().invoke({})


def test_compiled_graph_is_read_only_and_snapshot():
    graph = StateGraph()
    graph.add_node("a", lambda s: None).add_edge("a", END).set_entry_point("a")
    compiled = graph.compile(max_transitions=10)

    assert compiled.entry_point == "a"
    assert compiled.max_transitions == 10
    assert set(compiled.nodes) == {"a"}
    with pytest.raises(TypeError):
        compiled.nodes["b"] = lambda s: None
    with pytest.raises(AttributeError):
        compiled.entry_point = "b"

    # 编译后修改原图不影响已编译结果
    graph.add_node("b", lambda s: None).add_edge("b", END)
    assert set(compiled.nodes) == {"a"}
    _, trace = compiled.invoke({})
    assert [r["state"] for r in trace] == ["a"]
