"""窄屏交班 · 可办理证据 / 唯一接班名额仲裁。

业务背景（见任务说明）：
- 窄屏交班时甲、乙两岗原先都有可签部分，而读屏接班凭据只有一份、
  唯一接班名额只有一个。
- 迟到的甲卡插入同一刻，乙的已审部分被送往复核岗，未审部分仍可由本岗签回。
- 值班员只按“原确认键”，系统按当前阅读位置（或已授权的接班顺序）在
  甲的证据确认与乙的剩余部分之间安排这唯一名额；另一项标明由哪个窗口继续。
- 两种接班顺序均须当班负责人授权；暂停一个岗的回执不影响另一岗取得可办理部分。

状态以 JSON 文件持久化（默认 runtime/handoff_state.json），线程锁保证
“唯一名额”不会被重复赋权。所有写操作都是原子读-改-写。
"""
from __future__ import annotations

import json
import os
import threading
import uuid
from datetime import datetime, timezone
from pathlib import Path
from typing import Any

from fastapi import APIRouter, HTTPException
from pydantic import BaseModel, Field

router = APIRouter(prefix="/api/handoff", tags=["窄屏交接"])

_LOCK = threading.RLock()
_STATE_PATH = Path(os.environ.get("HANDOFF_STATE", "runtime/handoff_state.json"))


def _now() -> str:
    return datetime.now(timezone.utc).astimezone().isoformat(timespec="seconds")


def _seed_state(order: list[str] | None = None) -> dict[str, Any]:
    """构造标准交班场景。order 决定两张卡片的初始阅读顺序。"""
    default_order = ["jia-evidence", "yi-remainder"]
    reading_order = order or default_order
    cards = [
        {
            "id": "jia-evidence",
            "case_id": "jia",
            "case_label": "甲",
            "post_id": "jia",
            "home_window": "甲岗窗口",
            "home_window_id": "window-jia",
            "title": "甲的迟到证据确认",
            "arrival": "arrived",
            "arrival_badge": "已到",
            "receipt_no": "HZ-JIA-RCPT-001",
            "text": (
                "甲岗移交的迟到证据：用户反馈在 390 像素窄屏上提交原文后，"
                "预测回包延迟期间近期反馈区域发生跳动，需要按原签回编号 "
                "HZ-JIA-RCPT-001 核对证据并完成本次证据确认。"
            ),
            "portion_id": "jia-evidence",
            "portion_label": "迟到甲卡对应的证据确认部分",
            "initial_residual": 1,
            "residual": 1,
            "eligible": True,
            "eligibility_note": "迟到证据已到，两张原回执之一，本岗具备签回资格",
            "status": "waiting",
            "continues_at": None,
            "events": [
                {"at": "2026-12-08T08:00:00+08:00", "type": "receipt-created",
                 "note": "甲的原回执 HZ-JIA-RCPT-001 开立，含 1 项可签证据"},
                {"at": "2026-12-08T09:12:00+08:00", "type": "late-card-inserted",
                 "note": "迟到的甲卡插入当前阅读位置（已到）"},
            ],
        },
        {
            "id": "yi-remainder",
            "case_id": "yi",
            "case_label": "乙",
            "post_id": "yi",
            "home_window": "乙岗窗口",
            "home_window_id": "window-yi",
            "title": "乙的未审剩余部分",
            "arrival": "pending",
            "arrival_badge": "仍待接手",
            "receipt_no": "HZ-YI-RCPT-002",
            "text": (
                "乙岗移交记录：原回执 HZ-YI-RCPT-002 含两项余量，其中已审部分"
                "已同步送往复核岗继续处理，未审部分仍留在本岗，可由值班员按"
                "原确认键签回；长文本需自动折行且不得遮住保存入口。"
            ),
            "portion_id": "yi-unreviewed",
            "portion_label": "乙的已审部分送复核岗后，仍待本岗签回的未审余量",
            "initial_residual": 1,
            "residual": 1,
            "eligible": True,
            "eligibility_note": "已审部分已送复核岗；未审部分仍可由本岗签回，资格未被展示范围掩盖",
            "status": "waiting",
            "continues_at": None,
            "events": [
                {"at": "2026-12-08T08:05:00+08:00", "type": "receipt-created",
                 "note": "乙的原回执 HZ-YI-RCPT-002 开立，共两项余量"},
                {"at": "2026-12-08T09:12:00+08:00", "type": "reviewed-routed",
                 "note": "乙的已审部分被送往复核岗窗口，未审部分保留在本岗"},
            ],
        },
    ]
    order_index = {cid: idx + 1 for idx, cid in enumerate(reading_order)}
    for card in cards:
        card["reading_order"] = order_index[card["id"]]

    return {
        "board_id": "narrow-shift-board-20261208",
        "title": "窄屏交班 · 可办理证据视图",
        "updated_at": _now(),
        "supervisor": {
            "name": "当班负责人",
            "authorized_orders": [
                ["jia-evidence", "yi-remainder"],
                ["yi-remainder", "jia-evidence"],
            ],
            "authorization_refs": {
                "jia-evidence>yi-remainder": "AUTH-SUP-20261208-JY",
                "yi-remainder>jia-evidence": "AUTH-SUP-20261208-YJ",
            },
            "note": "两种接班顺序均已获当班负责人授权",
        },
        "credential": {
            "id": "SR-HANDOFF-0001",
            "kind": "读屏接班凭据",
            "slot_capacity": 1,
            "holder_card_id": None,
            "consumed": False,
        },
        "posts": [
            {"id": "jia", "name": "甲岗窗口", "window_id": "window-jia", "receipt_paused": False},
            {"id": "yi", "name": "乙岗窗口", "window_id": "window-yi", "receipt_paused": False},
            {"id": "review", "name": "复核岗窗口", "window_id": "window-review", "receipt_paused": False},
        ],
        "original_receipts": [
            {
                "receipt_no": "HZ-JIA-RCPT-001",
                "case_id": "jia",
                "post_id": "jia",
                "kind": "original",
                "title": "甲的两张原回执之一",
                "text": cards[0]["text"],
                "total": 1,
                "signed": 0,
                "remaining": 1,
                "created_at": "2026-12-08T08:00:00+08:00",
            },
            {
                "receipt_no": "HZ-YI-RCPT-002",
                "case_id": "yi",
                "post_id": "yi",
                "kind": "original",
                "title": "乙的两张原回执之一",
                "text": cards[1]["text"],
                "total": 2,
                "signed": 1,
                "remaining": 1,
                "parts": [
                    {"id": "yi-reviewed", "label": "已审部分", "amount": 1,
                     "status": "routed-review", "routed_to": "review"},
                    {"id": "yi-unreviewed", "label": "未审部分", "amount": 1,
                     "status": "signable"},
                ],
                "created_at": "2026-12-08T08:05:00+08:00",
            },
        ],
        "cards": cards,
        "arbitration": None,
        "sign_receipts": [],
        "event_log": [
            {"at": "2026-12-08T09:12:00+08:00", "type": "scenario-ready",
             "note": "同一刻：迟到甲卡插入；乙已审部分送复核岗，乙未审部分留本岗"},
        ],
    }


def _load() -> dict[str, Any]:
    if _STATE_PATH.exists():
        try:
            return json.loads(_STATE_PATH.read_text(encoding="utf-8"))
        except (json.JSONDecodeError, OSError):
            pass
    state = _seed_state()
    _persist(state)
    return state


def _persist(state: dict[str, Any]) -> None:
    _STATE_PATH.parent.mkdir(parents=True, exist_ok=True)
    tmp = _STATE_PATH.with_suffix(".json.tmp")
    tmp.write_text(json.dumps(state, ensure_ascii=False, indent=2), encoding="utf-8")
    os.replace(tmp, _STATE_PATH)


STATE: dict[str, Any] = _load()


# ---------------------------------------------------------------------------
# 请求模型
# ---------------------------------------------------------------------------

class ResetIn(BaseModel):
    order: list[str] | None = Field(default=None, description="可选的初始阅读顺序（须为两张卡的排列）")


class ReadingPositionIn(BaseModel):
    card_id: str | None = None
    order: list[str] | None = None


class ConfirmIn(BaseModel):
    card_id: str | None = Field(default=None, description="当前阅读位置的卡片；缺省按板上 reading_order")
    order: list[str] | None = Field(default=None, description="显式接班顺序，必须在授权顺序内")
    actor_window: str | None = "desk-narrow-window"


class SignIn(BaseModel):
    post_id: str | None = None
    via: str | None = "continuation-window"


class PauseIn(BaseModel):
    paused: bool


# ---------------------------------------------------------------------------
# 辅助
# ---------------------------------------------------------------------------

def _card(state: dict[str, Any], card_id: str) -> dict[str, Any]:
    for card in state["cards"]:
        if card["id"] == card_id:
            return card
    raise HTTPException(404, f"证据卡不存在：{card_id}")


def _post(state: dict[str, Any], post_id: str) -> dict[str, Any]:
    for post in state["posts"]:
        if post["id"] == post_id:
            return post
    raise HTTPException(404, f"岗位窗口不存在：{post_id}")


def _eligible_cards(state: dict[str, Any]) -> list[dict[str, Any]]:
    return [c for c in state["cards"] if c.get("eligible") and c.get("residual", 0) > 0]


def _authorized_ref(state: dict[str, Any], order: list[str]) -> str | None:
    key = ">".join(order)
    return state["supervisor"]["authorization_refs"].get(key)


def _log(state: dict[str, Any], kind: str, note: str) -> None:
    state["event_log"].append({"at": _now(), "type": kind, "note": note})
    state["updated_at"] = _now()


def _board_snapshot(state: dict[str, Any]) -> dict[str, Any]:
    return json.loads(json.dumps(state, ensure_ascii=False))


# ---------------------------------------------------------------------------
# 接口
# ---------------------------------------------------------------------------

@router.get("/board")
def board():
    """当前可办理证据板：两张卡片、两张原回执、唯一凭据与仲裁状态。"""
    with _LOCK:
        return _board_snapshot(STATE)


@router.post("/reset")
def reset(payload: ResetIn | None = None):
    """重置为标准交班场景（供冷开核对 / 两种顺序分别验证）。"""
    with _LOCK:
        order = payload.order if payload and payload.order else None
        if order is not None:
            ids = {c["id"] for c in _seed_state()["cards"]}
            if sorted(order) != sorted(ids) or len(order) != len(ids):
                raise HTTPException(422, "阅读顺序必须是甲、乙两张证据卡的完整排列")
        global STATE
        STATE = _seed_state(order)
        _persist(STATE)
        return {"ok": True, "board": _board_snapshot(STATE)}


@router.post("/reading-position")
def set_reading_position(payload: ReadingPositionIn):
    """更新“当前阅读位置”排列；不消耗名额、不提交任何签回。"""
    with _LOCK:
        if payload.order:
            order = payload.order
            ids = {c["id"] for c in STATE["cards"]}
            if sorted(order) != sorted(ids) or len(order) != len(ids):
                raise HTTPException(422, "阅读顺序必须是两张证据卡的完整排列")
        elif payload.card_id:
            target = _card(STATE, payload.card_id)
            others = [c["id"] for c in sorted(STATE["cards"], key=lambda c: c["reading_order"])
                      if c["id"] != target["id"]]
            order = [target["id"], *others]
        else:
            raise HTTPException(422, "需要 card_id 或 order")
        for idx, cid in enumerate(order, start=1):
            _card(STATE, cid)["reading_order"] = idx
        _log(STATE, "reading-position", f"当前阅读位置排列更新为：{' → '.join(order)}")
        _persist(STATE)
        return {"ok": True, "order": order, "board": _board_snapshot(STATE)}


@router.post("/confirm")
def confirm(payload: ConfirmIn):
    """值班员只按“原确认键”：系统仲裁唯一接班名额。

    规则：
    1. 已有仲裁结果时幂等返回，绝不重复赋权；
    2. 候选顺序来自当前阅读位置或显式 order，且必须属于当班负责人授权顺序；
    3. 顺序第一张卡获得唯一读屏接班凭据并在本窗完成证据确认（余量 -1、出签收回执）；
    4. 另一张卡余量不动、资格保留，标明由其所属窗口继续。
    """
    with _LOCK:
        if STATE["arbitration"] is not None:
            return {
                "ok": True,
                "idempotent": True,
                "message": "唯一接班名额已安排，不能重复赋权；另一项请前往标明的继续窗口办理",
                "arbitration": STATE["arbitration"],
                "board": _board_snapshot(STATE),
            }

        eligible = _eligible_cards(STATE)
        if len(eligible) < 2:
            raise HTTPException(409, "当前没有两张均可办理的证据，无法安排接班名额")

        if payload.order:
            order = list(payload.order)
            eligible_ids = {c["id"] for c in eligible}
            if set(order) != eligible_ids or len(order) != len(eligible):
                raise HTTPException(422, "接班顺序必须包含当前两张可办理证据卡")
        elif payload.card_id:
            target = _card(STATE, payload.card_id)
            if not target.get("eligible") or target.get("residual", 0) <= 0:
                raise HTTPException(409, f"{target['case_label']}卡当前不具备签回资格")
            other = next(c for c in eligible if c["id"] != target["id"])
            order = [target["id"], other["id"]]
        else:
            order = [c["id"] for c in sorted(eligible, key=lambda c: c["reading_order"])]

        auth_ref = _authorized_ref(STATE, order)
        if auth_ref is None:
            raise HTTPException(
                403,
                f"接班顺序 {' → '.join(order)} 未经当班负责人授权；两种授权顺序为 "
                + " / ".join(" → ".join(o) for o in STATE["supervisor"]["authorized_orders"]),
            )

        winner = _card(STATE, order[0])
        loser = _card(STATE, order[1])
        credential = STATE["credential"]

        # 唯一名额的原子占用：此处之后凭据 holder 唯一。
        credential["holder_card_id"] = winner["id"]
        credential["consumed"] = True

        sign_no = f"SIGN-{winner['case_id'].upper()}-SLOT-{uuid.uuid4().hex[:6].upper()}"
        receipt = {
            "receipt_no": sign_no,
            "kind": "handoff-slot",
            "card_id": winner["id"],
            "case_id": winner["case_id"],
            "original_receipt_no": winner["receipt_no"],
            "credential_id": credential["id"],
            "order": order,
            "authorized_by": STATE["supervisor"]["name"],
            "authorization_ref": auth_ref,
            "actor_window": payload.actor_window or "desk-narrow-window",
            "signed_label": winner["portion_label"],
            "issued_at": _now(),
        }
        STATE["sign_receipts"].append(receipt)

        winner["residual"] = max(0, winner["residual"] - 1)
        winner["status"] = "confirmed-at-handoff"
        winner["confirmed_receipt_no"] = sign_no

        # 同步更新胜者对应的原回执余量，保证“两张原回执、两项余量”账实相符。
        for original in STATE["original_receipts"]:
            if original["receipt_no"] == winner["receipt_no"]:
                original["signed"] = min(original["total"], original.get("signed", 0) + 1)
                original["remaining"] = max(0, original["total"] - original["signed"])
                break

        loser["continues_at"] = loser["home_window"]
        loser["continuation_window_id"] = loser["home_window_id"]
        loser["status"] = "awaiting-continuation"

        arbitration = {
            "id": f"ARB-{uuid.uuid4().hex[:8].upper()}",
            "credential_id": credential["id"],
            "slot_capacity": credential["slot_capacity"],
            "order": order,
            "winner_card_id": winner["id"],
            "winner_case": winner["case_label"],
            "winner_receipt_no": sign_no,
            "loser_card_id": loser["id"],
            "loser_case": loser["case_label"],
            "authorized_by": STATE["supervisor"]["name"],
            "authorization_ref": auth_ref,
            "continuation": {
                "card_id": loser["id"],
                "case_label": loser["case_label"],
                "post_id": loser["post_id"],
                "window": loser["home_window"],
                "window_id": loser["home_window_id"],
                "hint": f"另一项（{loser['title']}）由{loser['home_window']}继续办理",
            },
            "created_at": _now(),
        }
        STATE["arbitration"] = arbitration
        _log(STATE, "arbitration",
             f"按授权顺序 {' → '.join(order)} 安排唯一接班名额：{winner['case_label']}确认占用凭据 "
             f"{credential['id']}；{loser['case_label']}余量保留，转{loser['home_window']}继续")
        _persist(STATE)
        return {"ok": True, "arbitration": arbitration, "receipt": receipt,
                "board": _board_snapshot(STATE)}


@router.post("/cards/{card_id}/sign")
def sign_card(card_id: str, payload: SignIn | None = None):
    """在卡片所属窗口（或指定窗口）实际签回其可办理余量。

    这是“另一窗口继续”的办理入口，不占用唯一读屏接班凭据。
    若该岗回执通道被暂停，则不扣减余量、不出回执，返回 paused；
    其他岗位不受影响。
    """
    payload = payload or SignIn()
    with _LOCK:
        card = _card(STATE, card_id)
        post_id = payload.post_id or card["post_id"]
        post = _post(STATE, post_id)

        if card.get("residual", 0) <= 0:
            existing = next((r for r in STATE["sign_receipts"] if r["card_id"] == card_id), None)
            return {"ok": True, "idempotent": True, "already_signed": True,
                    "receipt": existing, "board": _board_snapshot(STATE)}

        if post.get("receipt_paused"):
            _log(STATE, "receipt-paused-block",
                 f"{post['name']}回执已暂停，{card['case_label']}卡签回未发出回执，余量保留")
            _persist(STATE)
            return {"ok": False, "paused": True,
                    "message": f"{post['name']}的回执已暂停；恢复后仍可签回 {card['title']}",
                    "card_id": card_id, "board": _board_snapshot(STATE)}

        sign_no = f"SIGN-{card['case_id'].upper()}-{post_id.upper()}-{uuid.uuid4().hex[:6].upper()}"
        receipt = {
            "receipt_no": sign_no,
            "kind": "post-sign",
            "card_id": card["id"],
            "case_id": card["case_id"],
            "post_id": post_id,
            "window": post["name"],
            "original_receipt_no": card["receipt_no"],
            "signed_label": card["portion_label"],
            "via": payload.via or "continuation-window",
            "issued_at": _now(),
        }
        STATE["sign_receipts"].append(receipt)
        card["residual"] = max(0, card["residual"] - 1)
        card["status"] = "confirmed-at-window"
        card["confirmed_receipt_no"] = sign_no

        for original in STATE["original_receipts"]:
            if original["receipt_no"] == card["receipt_no"]:
                original["signed"] = min(original["total"], original.get("signed", 0) + 1)
                original["remaining"] = max(0, original["total"] - original["signed"])
                break

        _log(STATE, "card-signed",
             f"{post['name']}实际取得 {card['case_label']} 的可办理部分，回执 {sign_no}")
        _persist(STATE)
        return {"ok": True, "receipt": receipt, "board": _board_snapshot(STATE)}


@router.post("/posts/{post_id}/receipt-pause")
def set_receipt_pause(post_id: str, payload: PauseIn):
    """暂停/恢复一个岗的回执通道；不影响其他岗实际办理。"""
    with _LOCK:
        post = _post(STATE, post_id)
        post["receipt_paused"] = payload.paused
        _log(STATE, "receipt-pause",
             f"{post['name']}回执通道已{'暂停' if payload.paused else '恢复'}")
        _persist(STATE)
        return {"ok": True, "post": post, "board": _board_snapshot(STATE)}


@router.get("/receipts")
def receipts():
    """核查两张原回执与全部签收回执。"""
    with _LOCK:
        return {
            "original_receipts": _board_snapshot(STATE)["original_receipts"],
            "sign_receipts": _board_snapshot(STATE)["sign_receipts"],
            "credential": _board_snapshot(STATE)["credential"],
            "arbitration": _board_snapshot(STATE)["arbitration"],
        }
