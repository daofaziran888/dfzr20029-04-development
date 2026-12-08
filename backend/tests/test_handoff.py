"""窄屏交班接班名额仲裁的后端业务测试。"""
import pytest
from fastapi.testclient import TestClient

from app.main import app
from app import handoff

client = TestClient(app)


@pytest.fixture(autouse=True)
def reset_board():
    # 每个用例都从标准场景开始，避免持久化状态串扰。
    r = client.post("/api/handoff/reset", json={})
    assert r.status_code == 200
    yield


def _board():
    return client.get("/api/handoff/board").json()


class TestHandoffSeed:
    def test_two_original_receipts_and_two_residuals(self):
        b = _board()
        receipts = b["original_receipts"]
        assert len(receipts) == 2
        nos = {r["receipt_no"] for r in receipts}
        assert {"HZ-JIA-RCPT-001", "HZ-YI-RCPT-002"} <= nos
        residuals = {r["receipt_no"]: r["remaining"] for r in receipts}
        assert residuals == {"HZ-JIA-RCPT-001": 1, "HZ-YI-RCPT-002": 1}
        cards = b["cards"]
        assert {c["id"] for c in cards} == {"jia-evidence", "yi-remainder"}
        assert all(c["eligible"] and c["residual"] == 1 for c in cards)
        assert [c["arrival_badge"] for c in sorted(cards, key=lambda c: c["reading_order"])] == [
            "已到",
            "仍待接手",
        ]

    def test_single_credential_and_both_orders_authorized(self):
        b = _board()
        cred = b["credential"]
        assert cred["id"] == "SR-HANDOFF-0001"
        assert cred["slot_capacity"] == 1
        assert cred["holder_card_id"] is None
        orders = {tuple(o) for o in b["supervisor"]["authorized_orders"]}
        assert orders == {
            ("jia-evidence", "yi-remainder"),
            ("yi-remainder", "jia-evidence"),
        }


class TestArbitration:
    @pytest.mark.parametrize("order,winner,loser,window", [
        (["jia-evidence", "yi-remainder"], "jia-evidence", "yi-remainder", "乙岗窗口"),
        (["yi-remainder", "jia-evidence"], "yi-remainder", "jia-evidence", "甲岗窗口"),
    ])
    def test_authorized_order_assigns_unique_slot(self, order, winner, loser, window):
        client.post("/api/handoff/reset", json={"order": order})
        resp = client.post("/api/handoff/confirm", json={"order": order})
        assert resp.status_code == 200, resp.text
        data = resp.json()
        arb = data["arbitration"]
        assert arb["order"] == order
        assert arb["winner_card_id"] == winner
        assert arb["loser_card_id"] == loser
        assert arb["authorized_by"] == "当班负责人"
        assert arb["continuation"]["window"] == window

        b = data["board"]
        # 唯一凭据只赋给胜者
        assert b["credential"]["consumed"] is True
        assert b["credential"]["holder_card_id"] == winner
        holders = [c["id"] for c in b["cards"] if c["status"] == "confirmed-at-handoff"]
        assert holders == [winner]
        winner_card = next(c for c in b["cards"] if c["id"] == winner)
        loser_card = next(c for c in b["cards"] if c["id"] == loser)
        assert winner_card["residual"] == 0
        # 另一项余量不动、资格保留，并标明继续窗口
        assert loser_card["residual"] == 1
        assert loser_card["eligible"] is True
        assert loser_card["continues_at"] == window

        # 胜者产生一张关联原回执的签收回执；两张原回执仍在
        assert len(b["sign_receipts"]) == 1
        sign = b["sign_receipts"][0]
        assert sign["original_receipt_no"] == winner_card["receipt_no"]
        assert sign["credential_id"] == "SR-HANDOFF-0001"
        assert len(b["original_receipts"]) == 2

    def test_repeat_confirm_is_idempotent_no_double_grant(self):
        first = client.post("/api/handoff/confirm", json={}).json()
        second = client.post("/api/handoff/confirm", json={}).json()
        assert second["idempotent"] is True
        assert second["arbitration"]["id"] == first["arbitration"]["id"]
        b = second["board"]
        assert len(b["sign_receipts"]) == 1
        assert b["credential"]["holder_card_id"] == first["arbitration"]["winner_card_id"]

    def test_unauthorized_or_malformed_order_rejected(self):
        resp = client.post("/api/handoff/confirm", json={"order": ["jia-evidence"]})
        assert resp.status_code == 422
        resp = client.post("/api/handoff/confirm", json={"order": ["ghost", "jia-evidence"]})
        assert resp.status_code == 422


class TestPostIndependence:
    def test_paused_post_does_not_block_other_post(self):
        # 暂停乙岗回执
        r = client.post("/api/handoff/posts/yi/receipt-pause", json={"paused": True})
        assert r.status_code == 200
        # 乙自己签回被暂停通道挡住，余量保留
        blocked = client.post("/api/handoff/cards/yi-remainder/sign", json={"post_id": "yi"})
        assert blocked.status_code == 200
        body = blocked.json()
        assert body["ok"] is False and body["paused"] is True
        yi = next(c for c in body["board"]["cards"] if c["id"] == "yi-remainder")
        assert yi["residual"] == 1
        # 甲岗仍能实际取得自己的可办理部分
        ok = client.post("/api/handoff/cards/jia-evidence/sign", json={"post_id": "jia"})
        assert ok.status_code == 200 and ok.json()["ok"] is True
        jia = next(c for c in ok.json()["board"]["cards"] if c["id"] == "jia-evidence")
        assert jia["residual"] == 0
        assert ok.json()["receipt"]["receipt_no"].startswith("SIGN-JIA")

    def test_continuation_after_arbitration(self):
        # 甲先占名额，乙作为另一项在乙岗窗口继续
        client.post("/api/handoff/reset", json={"order": ["jia-evidence", "yi-remainder"]})
        client.post("/api/handoff/confirm", json={})
        r = client.post("/api/handoff/cards/yi-remainder/sign", json={"post_id": "yi"})
        assert r.status_code == 200 and r.json()["ok"] is True
        b = r.json()["board"]
        yi = next(c for c in b["cards"] if c["id"] == "yi-remainder")
        assert yi["residual"] == 0 and yi["status"] == "confirmed-at-window"
        # 两张原回执的两项余量在两次办理后都归零，且原回执本身仍可核查
        rem = {x["receipt_no"]: x["remaining"] for x in b["original_receipts"]}
        assert rem == {"HZ-JIA-RCPT-001": 0, "HZ-YI-RCPT-002": 0}
        receipts = client.get("/api/handoff/receipts").json()
        assert len(receipts["original_receipts"]) == 2
        assert len(receipts["sign_receipts"]) == 2  # 甲槽位 + 乙窗口


class TestReadingPosition:
    def test_set_reading_position_reorders(self):
        r = client.post("/api/handoff/reading-position",
                       json={"order": ["yi-remainder", "jia-evidence"]})
        assert r.status_code == 200 and r.json()["order"] == ["yi-remainder", "jia-evidence"]
        b = _board()
        order_by_pos = [c["id"] for c in sorted(b["cards"], key=lambda c: c["reading_order"])]
        assert order_by_pos == ["yi-remainder", "jia-evidence"]
        # 仅更新阅读位置不产生任何签收回执或占用
        assert b["credential"]["holder_card_id"] is None
        assert b["arbitration"] is None
        assert b["sign_receipts"] == []
