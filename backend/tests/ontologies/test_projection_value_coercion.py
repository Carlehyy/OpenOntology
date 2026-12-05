"""投影值 coercion 的类型保真测试（PR-C）。

钉住四件事：
1. number 精确解析——bigint 主键/编号不经 float64；带小数尾缀的字面保精确
   Decimal（精度与 scale 逐字保留）；
2. date/datetime 分支——空格分隔/Z 后缀等入库形态归一为实例契约可接受的
   ISO 输出（修复"保存放行、投影后校验整批回滚"）；
3. 输出与 formal_modeling.validation 的 fromisoformat 口径一致；
4. 精确 Decimal 可直接通过实例契约的 number 校验（数值域统一）。

归属：本文件只钉 _coerce_props_to_type 这一层的类型分派、int/Decimal
类型身份、ISO 输出形态与报错翻译，参数化入参只取能区分这些分支的代表值；
数值/时间字面解析的全量边界（小数、科学计数、下划线、严格金额 scale-4、
空格/T 分隔的 naive 形态、非 ISO 拒绝等）归 tests/shared/test_numeric_utils.py
与 tests/shared/test_time_utils.py。
"""
import datetime as dt
from decimal import Decimal

import pytest

from app.ontologies.mappings.formal_projection_contract import (
    _coerce_props_to_type,
)


def _typed(**name_type: str) -> list[dict]:
    return [{"name": name, "type": type_} for name, type_ in name_type.items()]


# 只留能区分 coercion 层分支的代表值（纯整数→int、带 scale 字面→精确
# Decimal、千分位剥离、int64 上界、负号）；小数/科学计数/下划线/严格金额
# scale-4 等字面解析的全量边界归 tests/shared/test_numeric_utils.py。
@pytest.mark.parametrize(
    ("raw", "expected"),
    [
        # 大整数必须精确：雪花 ID 常见量级，曾因 float64 中转静默变值
        ("9007199254740993", 9007199254740993),
        # numeric(38,2) 列经归一化产出的带小数尾缀整值文本：精度+scale
        # 都逐字保留（Decimal 与 int 比较原生相等）
        ("9007199254740993.00", Decimal("9007199254740993.00")),
        # 千分位大整数：剥离分隔符后仍落精确 int
        ("9,007,199,254,740,993", 9007199254740993),
        # int64 上界：远超 float64 可逐位精确的 2^53 仍不出错
        ("9223372036854775807", 9223372036854775807),
        # 大负整数：负号不破坏精确路径
        ("-9007199254740993", -9007199254740993),
    ],
)
def test_number_coercion_exact(raw, expected):
    props = _coerce_props_to_type(
        {"amount": raw}, _typed(amount="number"))
    assert props["amount"] == expected
    assert type(props["amount"]) is type(expected)
    if isinstance(expected, Decimal):
        assert str(props["amount"]) == str(expected)


def test_number_coercion_rejects_garbage():
    with pytest.raises(ValueError, match="amount"):
        _coerce_props_to_type({"amount": "abc"}, _typed(amount="number"))


def test_native_values_pass_through_untouched():
    big = 2**63 - 1
    props = _coerce_props_to_type(
        {"amount": big, "flag": True, "tags": [1, 2]},
        _typed(amount="number", flag="boolean", tags="array"))
    assert props["amount"] == big
    assert props["flag"] is True
    assert props["tags"] == [1, 2]


@pytest.mark.parametrize(
    ("raw", "expected"),
    [
        # 数据库驱动/CSV 的空格分隔形态 → 截断到日（R2 回归：此前透传导致
        # 实例契约 fromisoformat 校验失败、投影整批回滚）
        ("2026-01-15 10:30:00", "2026-01-15"),
        ("2026-01-15T10:30:00", "2026-01-15"),
        ("2026-01-15", "2026-01-15"),
        ("2026-01-15T10:30:00+08:00", "2026-01-15"),
        # 钉住"按值自带偏移的墙面日期截断"语义：UTC 视角这是 01-14，
        # 业务日语义下取墙面日是设计选择（docstring 已声明）
        ("2026-01-15T00:30:00+08:00", "2026-01-15"),
    ],
)
def test_date_coercion_truncates_to_day(raw, expected):
    props = _coerce_props_to_type({"d": raw}, _typed(d="date"))
    assert props["d"] == expected
    # 输出必须能通过实例契约的 date 校验口径
    dt.date.fromisoformat(props["d"])


# 分隔符等解析变体在 tests/shared/test_time_utils.py 检查。
# 这里验证投影输出的时分秒、日期补午夜和时区偏移。
@pytest.mark.parametrize(
    ("raw", "expected"),
    [
        ("2026-01-15 10:30:00", "2026-01-15T10:30:00"),
        # date-only 补午夜：naive 输出不带偏移后缀
        ("2026-01-15", "2026-01-15T00:00:00"),
        # 空格分隔与 Z 后缀同时归一："T" 分隔 + 显式 UTC 偏移的精确输出
        ("2026-01-15 10:30:00Z", "2026-01-15T10:30:00+00:00"),
        # 显式非零偏移原样保留（不折 UTC）
        ("2026-01-15 10:30:00+08:00", "2026-01-15T10:30:00+08:00"),
    ],
)
def test_datetime_coercion_normalizes_separator(raw, expected):
    props = _coerce_props_to_type({"ts": raw}, _typed(ts="datetime"))
    assert props["ts"] == expected
    # 输出必须能通过实例契约的 datetime 校验口径
    dt.datetime.fromisoformat(props["ts"].replace("Z", "+00:00"))


def test_native_datetime_objects_pass_through_for_temporal_props():
    native = dt.datetime(2026, 1, 15, 10, 30)
    props = _coerce_props_to_type(
        {"d": native, "ts": native}, _typed(d="date", ts="datetime"))
    assert props["d"] is native  # 契约层 isinstance(datetime) 接受，不误拦
    assert props["ts"] is native


def test_temporal_coercion_error_is_actionable():
    with pytest.raises(ValueError, match="ISO 格式"):
        _coerce_props_to_type({"d": "15/01/2026"}, _typed(d="date"))
    with pytest.raises(ValueError, match="ISO 格式"):
        _coerce_props_to_type({"ts": "not-a-time"}, _typed(ts="datetime"))


def test_empty_string_still_means_null_for_typed_props():
    props = _coerce_props_to_type(
        {"amount": " ", "d": "", "name": "", "flag": ""},
        _typed(amount="number", d="date", name="string", flag="boolean"))
    assert props["amount"] is None
    assert props["d"] is None
    assert props["flag"] is None
    assert props["name"] == ""  # string 保留业务文本


def test_giant_int_rejected_by_instance_contract_not_crash():
    """对抗回归 A2：巨型 int 在实例契约处按"数值超域"拒绝（False），
    而不是 float() OverflowError 未捕获击穿校验。"""
    from app.ontologies.formal_modeling.validation import _is_value_of_type

    assert _is_value_of_type(10 ** 400, "number") is False
    assert _is_value_of_type(9007199254740993, "number") is True


def test_deeply_nested_json_payload_raises_actionable_error():
    """对抗回归 A5：深嵌套 JSON 载荷从 json.loads 逃出的 RecursionError
    必须被翻译成带属性名的 ValueError，而不是击穿投影。"""
    payload = "[" * 10000 + "]" * 10000
    with pytest.raises(ValueError, match="tags"):
        _coerce_props_to_type({"tags": payload}, _typed(tags="array"))


def test_coercion_error_message_truncates_giant_payload():
    """对抗复核回归：报错消息不得无界嵌入完整载荷（百万字符垃圾会经
    trial errors 列表原样返回 API）。"""
    import pytest as _pytest

    with _pytest.raises(ValueError, match="amount") as exc_info:
        _coerce_props_to_type({"amount": "x" * 5000}, _typed(amount="number"))
    assert len(str(exc_info.value)) < 300
