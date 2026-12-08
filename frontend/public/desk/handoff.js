// 窄屏交接证据视图控制器。
// 职责：
// - 按当前阅读位置渲染“已到”与“仍待接手”两张证据卡（键控复用）；
// - 唯一“原确认键”调用 /api/handoff/confirm，由后端在唯一接班名额内仲裁；
// - 仲裁后标明另一项的继续窗口，并可用 ?post=<window> 在对应窗口实际签回；
// - 岗位回执暂停/恢复、场景重置、两张原回执与余量核查均走后端状态。
// 本文件不做任何自动提交：只有用户按下原确认键或窗口签回键才发写请求。

import { $, api, createKeyedList, notify, setText } from "./client.js";

const params = new URLSearchParams(location.search);
const windowPost = params.get("post"); // jia | yi | review
const wantReset = params.get("reset") === "1";
const paramOrder = params.get("order"); // jia-first | yi-first（便捷种子）

const statusNode = $("handoff-status");
const confirmButton = $("handoff-confirm");
const arbitrationPanel = $("arbitration-panel");
const arbitrationResult = $("arbitration-result");
const credentialCard = $("credential-card");
const credentialState = $("credential-state");
const windowPerspective = $("window-perspective");
const windowPerspectiveText = $("window-perspective-text");
const windowSignButton = $("window-sign");

let board = null;
let activeCardId = null;
let windowTargetCard = null;
let actionBusy = false;

function orderFromParam() {
  if (paramOrder === "yi-first") return ["yi-remainder", "jia-evidence"];
  if (paramOrder === "jia-first") return ["jia-evidence", "yi-remainder"];
  return null;
}

// ---------------------------------------------------------------------------
// 卡片渲染
// ---------------------------------------------------------------------------

function createCardRow() {
  const article = document.createElement("article");
  article.className = "evidence-card";
  article.tabIndex = 0;
  article.dataset.testid = "evidence-card";

  const top = document.createElement("div");
  top.className = "card-top";

  const tag = document.createElement("span");
  tag.className = "case-tag";

  const badge = document.createElement("span");
  badge.className = "arrival-badge";
  badge.dataset.testid = "arrival-badge";

  const eligibility = document.createElement("span");
  eligibility.className = "eligibility";
  eligibility.dataset.testid = "eligibility";

  top.append(tag, badge, eligibility);

  const title = document.createElement("h3");

  const receipt = document.createElement("p");
  receipt.className = "receipt-line";
  receipt.dataset.testid = "receipt-no";
  const receiptLabel = document.createTextNode("原回执 / 签回编号：");
  const receiptNo = document.createElement("strong");
  receipt.append(receiptLabel, receiptNo);

  const text = document.createElement("p");
  text.className = "card-text";

  const facts = document.createElement("dl");
  facts.className = "card-facts";
  const residualBox = document.createElement("div");
  residualBox.className = "residual-box";
  const residualTerm = document.createElement("dt");
  residualTerm.textContent = "可签余量";
  const residualValue = document.createElement("dd");
  residualValue.dataset.testid = "residual";
  residualBox.append(residualTerm, residualValue);
  const portion = document.createElement("p");
  portion.className = "portion-note";
  facts.append(residualBox, portion);

  const outcome = document.createElement("div");
  outcome.className = "card-outcome";
  outcome.hidden = true;
  outcome.dataset.testid = "card-outcome";

  const continueLink = document.createElement("a");
  continueLink.className = "continue-link";
  continueLink.dataset.testid = "continue-window";
  continueLink.hidden = true;

  article.append(top, title, receipt, text, facts, outcome, continueLink);

  // 键盘/指针把卡片设为当前阅读位置。
  const selectAsReading = () => setActiveCard(article.dataset.cardId, { persist: true });
  article.addEventListener("focus", () => setActiveCard(article.dataset.cardId, { persist: false }));
  article.addEventListener("click", selectAsReading);
  article.addEventListener("keydown", (event) => {
    if (event.key === "Enter" || event.key === " ") {
      event.preventDefault();
      selectAsReading();
    }
  });

  return article;
}

function updateCardRow(row, card) {
  row.dataset.cardId = card.id;
  row.dataset.case = card.case_label;
  row.dataset.arrival = card.arrival;
  row.dataset.eligible = String(Boolean(card.eligible && card.residual > 0));
  row.setAttribute("aria-label", `${card.case_label}卡：${card.title}，${card.arrival_badge}，可签余量 ${card.residual}`);

  setText(row.querySelector(".case-tag"), `${card.home_window} · ${card.case_label}`);
  const badge = row.querySelector(".arrival-badge");
  setText(badge, card.arrival_badge);
  badge.className = `arrival-badge ${card.arrival}`;

  const eligibility = row.querySelector(".eligibility");
  if (card.residual > 0 && card.eligible) {
    setText(eligibility, "● 具备签回资格");
    eligibility.classList.remove("blocked");
  } else if (card.status === "confirmed-at-handoff" || card.status === "confirmed-at-window") {
    setText(eligibility, "✓ 已办理签回");
    eligibility.classList.remove("blocked");
  } else {
    setText(eligibility, "资格受限");
    eligibility.classList.add("blocked");
  }

  setText(row.querySelector("h3"), card.title);
  setText(row.querySelector(".receipt-line strong"), card.receipt_no);
  setText(row.querySelector(".card-text"), card.text);
  setText(row.querySelector(".residual-box dd"), String(card.residual));
  setText(row.querySelector(".portion-note"), `${card.portion_label}；${card.eligibility_note}`);

  const outcome = row.querySelector(".card-outcome");
  const link = row.querySelector(".continue-link");
  outcome.classList.remove("won", "continue");
  if (card.status === "confirmed-at-handoff" && board?.arbitration?.winner_card_id === card.id) {
    outcome.hidden = false;
    outcome.classList.add("won");
    setText(outcome, `✓ 已占用唯一接班凭据并在本窗确认；签收回执 ${card.confirmed_receipt_no || ""}`);
    link.hidden = true;
  } else if (card.status === "confirmed-at-window") {
    outcome.hidden = false;
    outcome.classList.add("won");
    setText(outcome, `✓ 已在${card.home_window}实际签回；回执 ${card.confirmed_receipt_no || ""}`);
    link.hidden = true;
  } else if (card.continues_at) {
    outcome.hidden = false;
    outcome.classList.add("continue");
    setText(outcome, `本项余量 ${card.residual} 保留，由${card.continues_at}继续办理（唯一凭据已安排给另一项）。`);
    link.hidden = false;
    link.href = `./handoff.html?post=${card.post_id}`;
    link.textContent = `前往${card.continues_at}继续 →`;
  } else {
    outcome.hidden = true;
    link.hidden = true;
  }

  row.classList.toggle("is-reading-position", card.id === activeCardId);
}

const cardList = createKeyedList($("evidence-board"), {
  keyOf: (card) => card.id,
  createRow: createCardRow,
  updateRow: updateCardRow,
  focusSelector: ".evidence-card",
});

// ---------------------------------------------------------------------------
// 状态渲染
// ---------------------------------------------------------------------------

function renderCredential() {
  const cred = board.credential;
  credentialCard.dataset.state = cred.consumed ? "held" : "free";
  setText($("credential-id"), cred.id);
  if (cred.consumed) {
    const holder = board.cards.find((c) => c.id === cred.holder_card_id);
    setText(credentialState, `唯一名额 · 已由${holder ? holder.case_label : ""}卡占用（1/1），不重复赋权`);
  } else {
    setText(credentialState, `唯一名额 · 空闲（0/${cred.slot_capacity} 已占用）`);
  }
}

function renderArbitration() {
  const arb = board.arbitration;
  if (!arb) {
    arbitrationPanel.hidden = true;
    arbitrationResult.replaceChildren();
    return;
  }
  arbitrationPanel.hidden = false;
  const winner = board.cards.find((c) => c.id === arb.winner_card_id);
  const loser = board.cards.find((c) => c.id === arb.loser_card_id);

  const summary = document.createElement("p");
  summary.className = "arb-summary";
  summary.dataset.testid = "arbitration-summary";
  summary.textContent =
    `按授权顺序 ${arb.order.map((id) => (id === arb.winner_card_id ? winner?.case_label : loser?.case_label)).join(" → ")}，` +
    `唯一接班名额安排给 ${arb.winner_case} 的证据确认；${arb.loser_case} 的剩余部分转 ${arb.continuation.window} 继续。`;

  const grid = document.createElement("div");
  grid.className = "arb-grid";
  const cells = [
    ["接班凭据", `${arb.credential_id}（容量 ${board.credential.slot_capacity}）`],
    ["授权负责人 / 授权号", `${arb.authorized_by} · ${arb.authorization_ref}`],
    ["本窗签收回执", arb.winner_receipt_no],
    ["顺序", arb.order.join(" → ")],
  ];
  for (const [label, value] of cells) {
    const cell = document.createElement("div");
    cell.className = "arb-cell";
    const span = document.createElement("span");
    span.textContent = label;
    const strong = document.createElement("strong");
    strong.textContent = value;
    cell.append(span, strong);
    grid.append(cell);
  }

  const cont = document.createElement("div");
  cont.className = "arb-continuation";
  cont.dataset.testid = "continuation-hint";
  cont.textContent = arb.continuation.hint;
  const contLink = document.createElement("a");
  contLink.className = "continue-link";
  const continuationPost = arb.continuation.post_id || arb.continuation.window_id;
  contLink.href = `./handoff.html?post=${continuationPost}`;
  contLink.dataset.testid = "continuation-link";
  contLink.textContent = `打开${arb.continuation.window} →`;
  cont.append(document.createElement("br"), contLink);

  arbitrationResult.replaceChildren(summary, grid, cont);

  confirmButton.textContent = "确认办理（原确认键）· 名额已安排";
  confirmButton.dataset.settled = "true";
}

function renderPosts() {
  const host = $("post-controls");
  host.replaceChildren();
  for (const post of board.posts) {
    const row = document.createElement("div");
    row.className = "post-row" + (post.receipt_paused ? " is-paused" : "");
    row.dataset.testid = "post-row";
    row.dataset.postId = post.id;

    const name = document.createElement("span");
    name.className = "post-name";
    name.textContent = post.name;

    const state = document.createElement("span");
    state.className = "post-state";
    state.dataset.testid = `post-state-${post.id}`;
    state.textContent = post.receipt_paused ? "回执通道已暂停：本岗签回暂不出回执、余量保留" : "回执通道正常，可实际取得本岗可办理部分";

    const toggle = document.createElement("button");
    toggle.type = "button";
    toggle.className = "btn pause-toggle";
    toggle.dataset.testid = `pause-${post.id}`;
    toggle.setAttribute("aria-pressed", String(post.receipt_paused));
    toggle.textContent = post.receipt_paused ? `恢复${post.name}回执` : `暂停${post.name}回执`;
    toggle.addEventListener("click", () => togglePause(post.id, !post.receipt_paused));

    row.append(name, state, toggle);
    host.append(row);
  }
}

function renderReceipts() {
  const host = $("receipts");
  host.replaceChildren();

  const groupTitle = (text) => {
    const h = document.createElement("p");
    h.className = "receipt-group-title";
    h.textContent = text;
    return h;
  };

  host.append(groupTitle("两张原回执（编号与两项余量）"));
  for (const r of board.original_receipts) {
    const row = document.createElement("div");
    row.className = "receipt-row";
    row.dataset.testid = "original-receipt";
    row.dataset.receiptNo = r.receipt_no;
    const code = document.createElement("code");
    code.textContent = r.receipt_no;
    const meta = document.createElement("div");
    meta.className = "receipt-meta";
    const rem = document.createElement("span");
    rem.dataset.testid = `remaining-${r.case_id}`;
    rem.textContent = `余量 ${r.remaining} / 共 ${r.total}`;
    const post = document.createElement("span");
    post.textContent = `归属：${r.post_id === "jia" ? "甲岗窗口" : r.post_id === "yi" ? "乙岗窗口" : r.post}`;
    meta.append(rem, post);
    const title = document.createElement("span");
    title.textContent = r.title;
    row.append(code, title, meta);
    host.append(row);
  }

  host.append(groupTitle(`签收回执（${board.sign_receipts.length}）`));
  if (!board.sign_receipts.length) {
    const empty = document.createElement("p");
    empty.className = "receipt-row";
    empty.textContent = "暂无签收回执；按下原确认键或在继续窗口办理后生成。";
    host.append(empty);
  }
  for (const r of board.sign_receipts) {
    const row = document.createElement("div");
    row.className = "receipt-row";
    row.dataset.testid = "sign-receipt";
    row.dataset.receiptNo = r.receipt_no;
    const code = document.createElement("code");
    code.textContent = r.receipt_no;
    const meta = document.createElement("div");
    meta.className = "receipt-meta";
    const orig = document.createElement("span");
    orig.textContent = `原回执 ${r.original_receipt_no}`;
    const kind = document.createElement("span");
    kind.textContent = r.kind === "handoff-slot" ? "唯一接班名额" : `岗位办理 · ${r.window || r.post_id}`;
    meta.append(orig, kind);
    row.append(code, meta);
    host.append(row);
  }
}

function renderWindowPerspective() {
  if (!windowPost || !["jia", "yi"].includes(windowPost)) {
    windowPerspective.hidden = true;
    return;
  }
  const card = board.cards.find((c) => c.post_id === windowPost && c.residual > 0)
    || board.cards.find((c) => c.post_id === windowPost);
  windowTargetCard = card || null;
  const post = board.posts.find((p) => p.id === windowPost);
  windowPerspective.hidden = false;
  windowPerspective.dataset.post = windowPost;
  windowPerspectiveText.textContent =
    `当前为${post ? post.name : windowPost}（${post?.window_id || ""}）继续办理窗口：` +
    (card ? `对应证据「${card.title}」，签回编号 ${card.receipt_no}，可签余量 ${card.residual}。` : "没有可办理卡片。");
  windowSignButton.dataset.cardId = card?.id || "";
  windowSignButton.disabled = false;
  if (post?.receipt_paused) {
    windowSignButton.textContent = `本岗回执已暂停（${post.name}）`;
  } else {
    windowSignButton.textContent = `在${post?.name || windowPost}签回`;
  }
}

function renderAll() {
  // 阅读顺序以服务端为准；默认激活第一张。
  const ordered = [...board.cards].sort((a, b) => a.reading_order - b.reading_order);
  if (!activeCardId || !board.cards.some((c) => c.id === activeCardId)) {
    activeCardId = ordered[0]?.id || null;
  }
  cardList.update(ordered);
  renderCredential();
  renderArbitration();
  renderPosts();
  renderReceipts();
  renderWindowPerspective();
}

function setActiveCard(cardId, { persist } = {}) {
  if (!cardId || cardId === activeCardId) {
    if (cardId) syncCardMarker();
    return;
  }
  activeCardId = cardId;
  syncCardMarker();
  if (persist) {
    // 显式选择会更新服务端阅读位置排列；失败不影响本地办理（confirm 带 card_id）。
    api("/api/handoff/reading-position", { card_id: cardId }).catch(() => {});
  }
}

function syncCardMarker() {
  for (const row of cardList.rows.values()) {
    row.classList.toggle("is-reading-position", row.dataset.cardId === activeCardId);
  }
}

// 滚动时按可视面积更新“当前阅读位置”（只改本地标记，不发请求）。
let scrollQueued = false;
window.addEventListener("scroll", () => {
  if (scrollQueued) return;
  scrollQueued = true;
  requestAnimationFrame(() => {
    scrollQueued = false;
    const cards = [...cardList.rows.values()];
    if (!cards.length) return;
    let best = null;
    let bestVisible = 0;
    for (const row of cards) {
      const rect = row.getBoundingClientRect();
      const visible = Math.max(0, Math.min(rect.bottom, innerHeight) - Math.max(rect.top, 0));
      if (visible > bestVisible) {
        bestVisible = visible;
        best = row;
      }
    }
    if (best && best.dataset.cardId !== activeCardId) {
      activeCardId = best.dataset.cardId;
      syncCardMarker();
    }
  });
  }, { passive: true });

// ---------------------------------------------------------------------------
// 动作
// ---------------------------------------------------------------------------

async function loadBoard(reset) {
  try {
    if (reset) {
      const order = orderFromParam();
      const payload = order ? { order } : {};
      const data = await api("/api/handoff/reset", payload);
      board = data.board;
      activeCardId = order ? order[0] : null;
      notify("交班场景已重置为标准双卡片状态。", false, "handoff-status");
    } else {
      board = await api("/api/handoff/board");
    }
    renderAll();
  } catch (error) {
    notify(`证据板加载失败：${error.message}`, true, "handoff-status");
  }
}

async function togglePause(postId, paused) {
  try {
    const data = await api(`/api/handoff/posts/${postId}/receipt-pause`, { paused });
    board = data.board;
    renderAll();
    const post = board.posts.find((p) => p.id === postId);
    notify(`${post.name}回执已${paused ? "暂停" : "恢复"}；其他岗位办理不受影响。`, false, "handoff-status");
  } catch (error) {
    notify(`回执控制失败：${error.message}`, true, "handoff-status");
  }
}

confirmButton.addEventListener("click", async () => {
  if (actionBusy) return;
  actionBusy = true;
  confirmButton.setAttribute("aria-busy", "true");
  try {
    const payload = activeCardId ? { card_id: activeCardId, actor_window: "narrow-desk" } : {};
    const data = await api("/api/handoff/confirm", payload);
    board = data.board;
    renderAll();
    if (data.idempotent) {
      notify(data.message || "唯一接班名额已安排。", false, "handoff-status");
    } else {
      const arb = data.arbitration;
      notify(`已按授权顺序安排：${arb.winner_case}占用唯一接班名额；${arb.loser_case}由${arb.continuation.window}继续。`, false, "handoff-status");
    }
  } catch (error) {
    notify(`原确认键办理失败：${error.message}`, true, "handoff-status");
  } finally {
    actionBusy = false;
    confirmButton.removeAttribute("aria-busy");
  }
});

windowSignButton.addEventListener("click", async () => {
  if (actionBusy || !windowTargetCard) return;
  actionBusy = true;
  windowSignButton.setAttribute("aria-busy", "true");
  try {
    const data = await api(`/api/handoff/cards/${windowTargetCard.id}/sign`, {
      post_id: windowPost,
      via: "window-perspective",
    });
    board = data.board;
    renderAll();
    if (data.ok && !data.paused) {
      notify(`本窗口已实际签回：${data.receipt.receipt_no}`, false, "handoff-status");
    } else if (data.paused) {
      notify(data.message || "该岗回执已暂停。", true, "handoff-status");
    } else {
      notify("该卡片已办理。", false, "handoff-status");
    }
  } catch (error) {
    notify(`窗口签回失败：${error.message}`, true, "handoff-status");
  } finally {
    actionBusy = false;
    windowSignButton.removeAttribute("aria-busy");
  }
});

$("handoff-reset").addEventListener("click", () => {
  void loadBoard(true);
});

// 初始加载：?reset=1 时重置（供确定性核对），否则读取当前板状态。
void loadBoard(wantReset);
