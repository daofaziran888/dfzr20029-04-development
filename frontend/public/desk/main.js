// 研判工作台控制器（窄屏稳定版）。
// 关键不变量：
// 1. 预测回包到达前后，判断面板只在预留槽位内更新文本，不插入/移除整段卡片；
// 2. 近期反馈清单按记录 id 键控复用节点，同步不重建、不丢焦点；
// 3. 两条相同原文靠唯一 id / 签回编号 QF-xxxx 区分；
// 4. 复核保存按“提交那一刻绑定的原记录 + 标签”执行，中断后可用原草稿重试；
// 5. 延迟只呈现等待状态，任何情况下都不会自动提交复核。

import { $, bindSubmit, createKeyedList, notify, api, setText } from "./client.js";

const FALLBACK_LABELS = ["正面", "负面", "中性"];

function signNoOf(item) {
  return item?.sign_no || `QF-${String(item?.id ?? "").padStart(4, "0")}`;
}

// 当前在“本条判断”面板中打开的记录；reviewDraft 是一次保存尝试绑定的原记录草稿。
let currentItem = null;
let reviewDraft = null;
let reviewSaving = false;

const labelSelect = $("label");
const reviewForm = $("review");
const reviewError = $("review-error");
const retryButton = $("review-retry");
const saveButton = $("review-save");

// ---------------------------------------------------------------------------
// 近期反馈清单：键控协调
// ---------------------------------------------------------------------------

function createCard(rowItem) {
  const article = document.createElement("article");
  article.className = "feedback-card";

  const text = document.createElement("p");
  text.className = "card-text";

  const meta = document.createElement("div");
  meta.className = "card-meta";

  const sign = document.createElement("span");
  sign.className = "card-sign-no";

  const state = document.createElement("span");
  state.className = "card-state";

  const open = document.createElement("button");
  open.type = "button";
  open.className = "btn secondary open-review";
  open.dataset.rowFocus = "true";
  open.addEventListener("click", () => {
    const latest = article._item;
    if (latest) openItem(latest, open);
  });

  meta.append(sign, state);
  article.append(text, meta, open);
  return article;
}

function updateCard(row, item) {
  row._item = item;
  const signNo = signNoOf(item);

  setText(row.querySelector(".card-text"), item.text);
  setText(row.querySelector(".card-sign-no"), `签回编号 ${signNo}`);

  const state = row.querySelector(".card-state");
  if (item.reviewed) {
    setText(state, `已复核 · ${item.reviewed}`);
    state.classList.add("is-reviewed");
  } else {
    setText(state, item.suggested ? `模型建议 · ${item.suggested}` : "待人工判断");
    state.classList.remove("is-reviewed");
  }

  const button = row.querySelector(".open-review");
  button.dataset.recordId = String(item.id);
  button.dataset.signNo = signNo;
  const buttonLabel = item.reviewed
    ? `查看复核 · ${item.reviewed}`
    : `复核 · ${item.suggested || "待判断"}`;
  setText(button, buttonLabel);
  button.setAttribute("aria-label", `${buttonLabel}，签回编号 ${signNo}`);
}

const list = createKeyedList($("items"), {
  keyOf: (item) => item.id,
  createRow: createCard,
  updateRow: updateCard,
  focusSelector: ".open-review",
});

function syncLabelOptions(labels) {
  const existing = new Set(Array.from(labelSelect.options).map((o) => o.value));
  for (const label of labels || FALLBACK_LABELS) {
    if (!existing.has(label)) {
      labelSelect.add(new Option(label, label));
      existing.add(label);
    }
  }
}

async function syncRecent() {
  const data = await api("/api/triage/recent");
  syncLabelOptions(data.labels);
  list.update(data.items || []);
  $("items-empty").hidden = (data.items || []).length > 0;
  return data;
}

// ---------------------------------------------------------------------------
// 本条判断面板
// ---------------------------------------------------------------------------

function renderJudgment(item) {
  currentItem = item;
  const panel = $("result");
  panel.dataset.state = "ready";

  setText($("result-sign"), `签回编号 ${signNoOf(item)}`);
  setText(
    $("prediction"),
    `${item.suggested || "证据不足，待人工复核"} · 样本相似度 ${Math.round((item.score ?? 0) * 100)}%`,
  );
  setText(
    $("example"),
    item.example ? `相近样本：${item.example}` : "没有相同的文本特征",
  );

  // 已保存标签优先回填；否则回填模型建议；都没有则停在占位项。
  labelSelect.value = item.reviewed || item.suggested || "";
  saveButton.dataset.boundRecordId = String(item.id);

  $("result-placeholder").hidden = true;
  hideReviewError();
  retryButton.hidden = true;
  reviewDraft = null;
}

function showReviewError(message, draft) {
  reviewError.textContent = message;
  reviewError.hidden = false;
  if (draft) {
    retryButton.hidden = false;
    retryButton.textContent = `重试保存（${signNoOf(draft)}）`;
    retryButton.dataset.draftId = String(draft.id);
  } else {
    retryButton.hidden = true;
  }
}

function hideReviewError() {
  reviewError.hidden = true;
  reviewError.textContent = "";
}

/** 打开近期反馈中的一笔：只更新面板，不移动焦点、不滚动页面。 */
function openItem(item) {
  renderJudgment(item);
  notify(`已打开 ${signNoOf(item)}`);
}

// ---------------------------------------------------------------------------
// 预测提交（迟到回包 1200ms 等延迟由网络/测试控制，界面保持稳定）
// ---------------------------------------------------------------------------

bindSubmit($("form"), async () => {
  const text = $("message").value;
  if (!text || text.trim().length < 2) {
    notify("请输入至少两个字的原文。", true);
    return;
  }

  // 等待态只更新状态槽位与面板状态；预测行保持空槽（CSS 预留高度），
  // 这样任何“等待本条判断文本出现”的核对都会在真实回包呈现时才命中。
  const panel = $("result");
  panel.dataset.state = "loading";
  $("result-placeholder").hidden = true;
  setText($("prediction"), "");
  setText($("example"), "");
  hideReviewError();
  retryButton.hidden = true;
  notify("预测返回中，请稍候…");

  try {
    const item = await api("/api/triage/predict", { text });
    renderJudgment(item);
    notify(`预测已保存（${signNoOf(item)}）`);
    // 清单键控同步：新卡按 id 插入，既有节点与焦点不受重建影响。
    try {
      await syncRecent();
    } catch (syncError) {
      // 清单同步失败不影响本条判断；下次刷新或保存复核时会再同步。
      notify(`判断已呈现，但近期清单同步失败：${syncError.message}`, true);
    }
  } catch (error) {
    panel.dataset.state = "error";
    setText($("prediction"), "");
    const placeholder = $("result-placeholder");
    placeholder.hidden = false;
    placeholder.textContent = `预测请求失败：${error.message}。可修改原文后重新提交。`;
    notify(`预测失败：${error.message}`, true);
  }
});

// ---------------------------------------------------------------------------
// 复核保存 + 中断重试（按原记录确认标签与焦点归属）
// ---------------------------------------------------------------------------

async function saveReview(draft) {
  if (reviewSaving) return;
  reviewSaving = true;
  reviewForm.setAttribute("aria-busy", "true");
  hideReviewError();
  try {
    const saved = await api(`/api/triage/${draft.id}/review`, { label: draft.label });

    // 先记录焦点归属：重试按钮一旦 hidden（display:none），浏览器会把焦点
    // 移到 body，因此必须在隐藏前判断，成功后把焦点交还同记录的原确认键。
    const focusWasRetry = document.activeElement === retryButton;

    reviewDraft = null;
    retryButton.hidden = true;
    await syncRecent();

    // 若面板仍显示原记录，用服务端确认的标签回填。
    if (currentItem && String(currentItem.id) === String(draft.id)) {
      currentItem = { ...currentItem, reviewed: saved.reviewed };
      labelSelect.value = saved.reviewed;
      saveButton.dataset.boundRecordId = String(draft.id);
    }
    notify(`复核已保存 · ${saved.reviewed}（${saved.sign_no || signNoOf(draft)}）`);

    // 重试成功后把焦点归还同一条原记录的原确认键，保持键盘办理连续。
    if (focusWasRetry) {
      saveButton.focus({ preventScroll: true });
    }
  } catch (error) {
    const message = `保存回包中断：${error.message}。标签仍按原记录 ${signNoOf(draft)} 保留，可重试。`;
    showReviewError(message, draft);
    notify(`复核保存失败：${error.message}`, true);
  } finally {
    reviewSaving = false;
    reviewForm.removeAttribute("aria-busy");
  }
}

// 主确认键：提交当前面板绑定记录与当前所选标签。
bindSubmit(reviewForm, async () => {
  const id = currentItem?.id;
  const label = labelSelect.value;
  if (!id) {
    const message = "请先提交原文，或从近期反馈中选择一条记录，再保存复核。";
    showReviewError(message, null);
    notify(message, true);
    return;
  }
  if (!label) {
    const message = "请选择确认的主题。";
    showReviewError(message, null);
    notify(message, true);
    return;
  }
  // 在提交这一刻固化“原记录 + 标签”草稿；之后即使打开别的记录，
  // 重试仍指向这份草稿对应的原记录。
  reviewDraft = { id, label };
  await saveReview(reviewDraft);
});

// 显式重试：永远使用失败时固化的原记录草稿。
retryButton.addEventListener("click", () => {
  if (reviewDraft) void saveReview(reviewDraft);
});

// 手动刷新近期清单。
$("refresh-recent").addEventListener("click", async () => {
  try {
    await syncRecent();
    notify("近期反馈已刷新。");
  } catch (error) {
    notify(`清单刷新失败：${error.message}`, true);
  }
});

// 初始加载：只拉取清单与标签，不弹出任何自动提交。
syncRecent().catch((error) => notify(error.message, true));
