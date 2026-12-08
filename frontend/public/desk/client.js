// 研判工作台 / 窄屏交接共享的最小 DOM 与请求工具。
// 设计约束：
// - 列表更新按记录 id 做键控复用，绝不整体 replaceChildren 重建，
//   保证键盘焦点与阅读位置不会因清单同步而丢失；
// - 所有异步失败都抛给调用方，由界面显式呈现重试入口，
//   任何“延迟提示”都不会替用户提交表单。

export const $ = (id, root = document) => root.getElementById(id);

export function $$(selector, root = document) {
  return Array.from(root.querySelectorAll(selector));
}

/** 在保留 #status 预留槽位的前提下写入状态消息。 */
export function notify(message, error = false, targetId = "status") {
  const node = $(targetId);
  if (!node) return;
  node.textContent = message;
  node.classList.toggle("error", Boolean(error));
  node.dataset.tone = error ? "error" : "info";
}

/** 统一 JSON 请求；data 为 undefined 时发 GET。 */
export async function api(path, data, init = {}) {
  const response = await fetch(path, {
    ...init,
    headers: { "Content-Type": "application/json", ...(init.headers || {}) },
    ...(data === undefined ? {} : { method: "POST", body: JSON.stringify(data) }),
  });
  if (!response.ok) {
    const body = await response.json().catch(() => ({}));
    throw new Error(
      typeof body.detail === "string"
        ? body.detail
        : body.detail && typeof body.detail === "object" && body.detail.message
          ? body.detail.message
          : `请求失败（${response.status}）`,
    );
  }
  return response.json();
}

/**
 * 绑定表单提交：串行化同一表单的提交（busy 期间忽略重复提交），
 * 用 aria-busy 暴露状态，但【不 disable 按钮】——
 * 禁用当前持有焦点的按钮会把焦点甩到 body，破坏键盘办理顺序。
 */
export function bindSubmit(form, handler) {
  let busy = false;
  form.addEventListener("submit", async (event) => {
    event.preventDefault();
    if (busy) return;
    busy = true;
    form.setAttribute("aria-busy", "true");
    form.dataset.busy = "true";
    try {
      await handler();
    } finally {
      busy = false;
      form.removeAttribute("aria-busy");
      delete form.dataset.busy;
    }
  });
  return {
    isBusy: () => busy,
    async run(handler) {
      if (busy) return;
      busy = true;
      form.setAttribute("aria-busy", "true");
      try {
        await handler();
      } finally {
        busy = false;
        form.removeAttribute("aria-busy");
      }
    },
  };
}

/**
 * 键控列表协调器：
 * - 已有行节点按 key 复用并就地更新（文本/属性/按钮文案）；
 * - 新行插入到正确位置，旧行删除；顺序不变时不移动任何节点；
 * - 更新前后保护列表内焦点：若焦点原本在某行控件上，更新后仍回到同一控件。
 *
 * @param {HTMLElement} container 列表容器
 * @param {object} options
 *   keyOf(item) -> string|number
 *   createRow(item) -> HTMLElement  仅在首次出现时调用
 *   updateRow(row, item)            每次数据到达时就地刷新
 *   focusSelector                   行内可聚焦控件选择器（用于焦点归属）
 */
export function createKeyedList(container, options) {
  const { keyOf, createRow, updateRow, focusSelector = "[data-row-focus]" } = options;
  const rows = new Map();

  function update(items) {
    const active = document.activeElement;
    const activeRow = active instanceof HTMLElement ? active.closest("[data-row-key]") : null;
    const activeKey = activeRow ? activeRow.dataset.rowKey : null;
    const activeControl = active && active.matches?.(focusSelector) ? active : null;

    const seen = new Set();
    let previousNode = null;

    for (const item of items) {
      const key = String(keyOf(item));
      seen.add(key);
      let row = rows.get(key);
      if (!row) {
        row = createRow(item);
        row.dataset.rowKey = key;
        rows.set(key, row);
      }
      updateRow(row, item);

      // 按 items 顺序把行放到正确位置；已在正确位置时 insertBefore 为空操作。
      if (row.previousElementSibling !== previousNode || row.parentElement !== container) {
        container.insertBefore(row, previousNode ? previousNode.nextSibling : container.firstChild);
      }
      previousNode = row;
    }

    for (const [key, row] of Array.from(rows.entries())) {
      if (!seen.has(key)) {
        row.remove();
        rows.delete(key);
      }
    }

    // 焦点归属恢复：节点被复用/移动后，把焦点还给原来的行内控件。
    if (activeKey !== null) {
      const row = rows.get(activeKey);
      const control = activeControl && activeControl.isConnected
        ? activeControl
        : row?.querySelector(focusSelector);
      if (control && document.activeElement !== control) {
        control.focus({ preventScroll: true });
      }
    }
    return rows;
  }

  function getRow(key) {
    return rows.get(String(key));
  }

  return { update, getRow, rows };
}

/** 安全地把文本写入元素（避免 innerHTML 注入）。 */
export function setText(node, text) {
  if (node && node.textContent !== String(text ?? "")) node.textContent = String(text ?? "");
}
