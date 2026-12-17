// ==UserScript==
// @name         Gemini 工具箱：固定模型/思考等级 + 多选删除会话
// @namespace    https://gemini.google.com/
// @version      0.1.1
// @description  1) 固定 Gemini 的模型与思考等级；2) 侧边栏多选会话并批量删除
// @match        https://gemini.google.com/*
// @run-at       document-idle
// @grant        GM_getValue
// @grant        GM_setValue
// @grant        GM_registerMenuCommand
// ==/UserScript==

(function () {
  "use strict";

  /* ================= 基础工具 ================= */
  const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
  async function waitFor(fn, timeout = 3000, interval = 100) {
    const t0 = Date.now();
    for (;;) {
      try {
        const v = fn();
        if (v) return v;
      } catch (e) {}
      if (Date.now() - t0 > timeout) return null;
      await sleep(interval);
    }
  }

  const store = {
    get(key, def) {
      try {
        if (typeof GM_getValue === "function") return GM_getValue(key, def);
      } catch (e) {}
      try {
        const v = localStorage.getItem("gtk:" + key);
        return v == null ? def : JSON.parse(v);
      } catch (e) {
        return def;
      }
    },
    set(key, val) {
      try {
        if (typeof GM_setValue === "function") return GM_setValue(key, val);
      } catch (e) {}
      try {
        localStorage.setItem("gtk:" + key, JSON.stringify(val));
      } catch (e) {}
    },
  };

  /* ================= DOM 辅助(页面启用 Trusted Types,禁用 innerHTML) ================= */
  function h(tag, attrs, text) {
    const el = document.createElement(tag);
    if (attrs) {
      for (const [k, v] of Object.entries(attrs)) {
        if (k === "class") el.className = v;
        else el.setAttribute(k, v);
      }
    }
    if (text != null) el.textContent = text;
    return el;
  }

  /* ================= 配置 ================= */
  const MODES = [
    { key: "Auto", label: "自动", match: "自动" },
    { key: "Hydrogen", label: "日常帮助", match: "Hydrogen" },
    { key: "Neon", label: "更深入的分析", match: "Neon" },
    { key: "Carbon", label: "代码和复杂工作", match: "Carbon" },
  ];
  const LEVELS = ["低", "中", "高"];
  const DEFAULT_CFG = { mode: "Neon", thinking: "高" };
  let cfg = Object.assign({}, DEFAULT_CFG, store.get("cfg", {}));

  function modeInfo(key) {
    return MODES.find((m) => m.key === key) || MODES.find((m) => m.label === key) || MODES[2];
  }

  /* ================= 功能一：固定模型与思考等级 ================= */
  const MODE_BTN = 'button[data-test-id="bard-mode-menu-button"]';

  function parseCurrent(btn) {
    if (!btn) return null;
    const m = /当前模式为“([^”]+)”/.exec(btn.getAttribute("aria-label") || "");
    if (!m) return null;
    const parts = m[1].trim().split(/\s+/);
    return { mode: parts[0] || "", level: parts.slice(1).join(" ") || "" };
  }
  function modeMatches(curMode, key) {
    const info = modeInfo(key);
    return curMode === info.key || curMode === info.label;
  }
  function visibleModeMenu() {
    return (
      [...document.querySelectorAll('gem-menu[data-test-id="gem-mode-menu"]')].find(
        (m) => m.getBoundingClientRect().width > 0
      ) || null
    );
  }
  function visibleMenuItems() {
    return [...document.querySelectorAll("gem-menu-item")].filter((el) => {
      const r = el.getBoundingClientRect();
      return r.width > 0 && r.height > 0;
    });
  }
  async function openModeMenu() {
    const existing = visibleModeMenu();
    if (existing) return existing;
    const btn = document.querySelector(MODE_BTN);
    if (!btn) return null;
    btn.click();
    return await waitFor(visibleModeMenu, 2000);
  }
  async function applyMode(key) {
    const menu = await openModeMenu();
    if (!menu) return false;
    const info = modeInfo(key);
    const item = [...menu.querySelectorAll("gem-menu-item")].find((it) => {
      const t = (it.innerText || "").replace(/\s+/g, " ");
      return t.includes(info.match) || t.includes(info.label);
    });
    if (!item) return false;
    item.click();
    await sleep(500);
    return true;
  }
  async function applyLevel(level) {
    const menu = await openModeMenu();
    if (!menu) return false;
    const entry = [...menu.querySelectorAll("gem-menu-item")].find((it) =>
      (it.innerText || "").includes("思考等级")
    );
    if (!entry) return false;
    entry.click();
    await sleep(400);
    const opt = await waitFor(
      () =>
        visibleMenuItems().find((it) => {
          const first = (it.innerText || "").trim().split("\n")[0].trim();
          return first === level;
        }),
      1500
    );
    if (!opt) return false;
    opt.click();
    await sleep(400);
    return true;
  }

  let pinRunning = false;
  async function ensurePinned() {
    if (pinRunning) return;
    if (visibleModeMenu()) return; // 用户/脚本正开着菜单，不打扰
    const btn = document.querySelector(MODE_BTN);
    const cur = parseCurrent(btn);
    if (!cur) return;
    const wantMode = cfg.mode;
    const wantLevel = cfg.thinking;
    const modeOk = modeMatches(cur.mode, wantMode);
    const levelOk = !wantLevel || cur.level === wantLevel;
    if (modeOk && levelOk) return;

    pinRunning = true;
    try {
      if (!modeOk) await applyMode(wantMode);
      const cur2 = parseCurrent(document.querySelector(MODE_BTN));
      if (wantLevel && cur2 && cur2.level !== wantLevel) await applyLevel(wantLevel);
    } finally {
      pinRunning = false;
    }
  }

  setInterval(() => {
    if (document.visibilityState === "hidden") return;
    ensurePinned();
  }, 1500);
  setTimeout(ensurePinned, 800);

  /* ================= 功能二：多选会话并删除 ================= */
  const NAV_SEL = 'mat-nav-list[aria-label="近期对话"]';
  const ITEM_SEL = 'gem-nav-list-item[data-test-id="conversation"]';

  let selectMode = false;
  const selected = new Set();
  let toolbarEl = null;
  let toolbarSig = "";
  let progressText = "";
  let deleting = false;

  const styleEl = document.createElement("style");
  styleEl.textContent = `
    .gtk-toolbar { display:flex; align-items:center; gap:6px; padding:4px 12px 6px; flex-wrap:wrap; font-size:12px; color:inherit; }
    .gtk-btn { font:inherit; font-size:12px; line-height:20px; padding:2px 10px; border-radius:999px; border:1px solid rgba(128,128,128,.45); background:transparent; color:inherit; cursor:pointer; }
    .gtk-btn:hover { background:rgba(128,128,128,.15); }
    .gtk-btn.gtk-danger { border-color:#d93025; color:#d93025; }
    .gtk-btn[disabled] { opacity:.45; cursor:default; }
    .gtk-toolbar .gtk-info { opacity:.75; }
    gem-nav-list-item.gtk-selectable > a { padding-left:30px !important; }
    gem-nav-list-item.gtk-selectable .gtk-check { position:absolute; left:8px; top:50%; transform:translateY(-50%); display:flex; align-items:center; justify-content:center; width:18px; height:18px; z-index:2; cursor:pointer; }
    gem-nav-list-item.gtk-selectable .gtk-check input { margin:0; width:14px; height:14px; accent-color:#1a73e8; cursor:pointer; }
    .gtk-modal-backdrop { position:fixed; inset:0; background:rgba(0,0,0,.45); display:flex; align-items:center; justify-content:center; z-index:2147483000; }
    .gtk-modal { background:Canvas; color:CanvasText; border-radius:12px; padding:16px 18px; min-width:260px; max-width:420px; box-shadow:0 8px 30px rgba(0,0,0,.35); font:14px/1.5 system-ui,sans-serif; }
    .gtk-modal h3 { margin:0 0 8px; font-size:15px; }
    .gtk-modal p { margin:0 0 10px; opacity:.85; font-size:13px; word-break:break-all; }
    .gtk-modal .gtk-row { display:flex; align-items:center; gap:8px; margin:8px 0; }
    .gtk-modal select { font:inherit; padding:2px 6px; }
    .gtk-modal .gtk-actions { display:flex; justify-content:flex-end; gap:8px; margin-top:14px; }
  `;
  document.head.appendChild(styleEl);

  function updateToolbar(force) {
    if (!toolbarEl || !toolbarEl.isConnected) {
      toolbarEl = document.createElement("div");
      toolbarEl.className = "gtk-toolbar";
      toolbarEl.addEventListener("click", onToolbarClick);
      toolbarSig = ""; // 新节点必须重新渲染内容
    }
    const nav = document.querySelector(NAV_SEL);
    if (!nav) return;
    if (toolbarEl.nextElementSibling !== nav) {
      nav.parentElement.insertBefore(toolbarEl, nav);
    }
    const count = selected.size;
    const allLoaded = [...document.querySelectorAll(ITEM_SEL)];
    const allChecked = allLoaded.length > 0 && allLoaded.every((it) => selected.has(it.getAttribute("data-conversation-id")));
    const sig = JSON.stringify([selectMode, count, allChecked, progressText, deleting]);
    if (!force && sig === toolbarSig) return;
    toolbarSig = sig;
    toolbarEl.replaceChildren();
    if (!selectMode) {
      const b = h("button", { class: "gtk-btn", "data-act": "toggle" }, "多选会话");
      toolbarEl.appendChild(b);
      return;
    }
    const bAll = h("button", { class: "gtk-btn", "data-act": "all" }, allChecked ? "取消全选" : "全选已加载");
    if (deleting) bAll.disabled = true;
    const bDel = h("button", { class: "gtk-btn gtk-danger", "data-act": "del" }, `删除 (${count})`);
    if (count === 0 || deleting) bDel.disabled = true;
    const bExit = h("button", { class: "gtk-btn", "data-act": "exit" }, "退出");
    if (deleting) bExit.disabled = true;
    const info = h("span", { class: "gtk-info" }, progressText || `已选 ${count} 个`);
    toolbarEl.append(bAll, bDel, bExit, info);
  }

  function syncItems() {
    const items = [...document.querySelectorAll(ITEM_SEL)];
    for (const item of items) {
      const id = item.getAttribute("data-conversation-id");
      const a = item.querySelector("a");
      if (!a) continue;
      if (!selectMode) {
        item.classList.remove("gtk-selectable");
        a.querySelector(".gtk-check")?.remove();
        continue;
      }
      item.classList.add("gtk-selectable");
      let check = a.querySelector(".gtk-check");
      if (!check) {
        check = h("label", { class: "gtk-check" });
        check.appendChild(h("input", { type: "checkbox" }));
        a.appendChild(check);
      }
      const input = check.querySelector("input");
      if (input && input.checked !== selected.has(id)) input.checked = selected.has(id);
    }
    updateToolbar();
  }

  function toggleSelect(id) {
    if (!id) return;
    if (selected.has(id)) selected.delete(id);
    else selected.add(id);
    syncItems();
  }

  function onToolbarClick(e) {
    const btn = e.target.closest("button[data-act]");
    if (!btn || btn.disabled) return;
    const act = btn.getAttribute("data-act");
    if (act === "toggle") {
      selectMode = true;
      selected.clear();
      syncItems();
      updateToolbar(true);
    } else if (act === "exit") {
      selectMode = false;
      selected.clear();
      progressText = "";
      syncItems();
      updateToolbar(true);
    } else if (act === "all") {
      const ids = [...document.querySelectorAll(ITEM_SEL)].map((it) => it.getAttribute("data-conversation-id"));
      const allChecked = ids.length > 0 && ids.every((id) => selected.has(id));
      if (allChecked) ids.forEach((id) => selected.delete(id));
      else ids.forEach((id) => selected.add(id));
      syncItems();
    } else if (act === "del") {
      deleteSelected();
    }
  }

  // 选择模式下点击整行 = 勾选/取消（不跳转会话）
  document.addEventListener(
    "click",
    (e) => {
      if (!selectMode || deleting) return;
      const item = e.target.closest ? e.target.closest(ITEM_SEL) : null;
      if (!item) return;
      if (e.target.closest(".gtk-check")) return; // 让 checkbox 自己处理
      e.preventDefault();
      e.stopPropagation();
      toggleSelect(item.getAttribute("data-conversation-id"));
    },
    true
  );
  document.addEventListener(
    "change",
    (e) => {
      if (!selectMode || deleting) return;
      const t = e.target;
      if (!t || !t.matches || !t.matches(".gtk-check input")) return;
      const item = t.closest(ITEM_SEL);
      if (!item) return;
      const id = item.getAttribute("data-conversation-id");
      if (t.checked) selected.add(id);
      else selected.delete(id);
      updateToolbar();
    },
    true
  );

  function showModal(build) {
    return new Promise((resolve) => {
      const wrap = h("div", { class: "gtk-modal-backdrop" });
      const box = h("div", { class: "gtk-modal", role: "dialog" });
      wrap.appendChild(box);
      const close = (val) => {
        wrap.remove();
        resolve(val);
      };
      build(box, close);
      wrap.addEventListener("click", (e) => {
        if (e.target === wrap) close(null);
      });
      document.body.appendChild(wrap);
    });
  }

  async function deleteOne(id) {
    const item = document.querySelector(`${ITEM_SEL}[data-conversation-id="${id}"]`);
    if (!item) return;
    item.scrollIntoView({ block: "nearest" });
    const btn =
      item.querySelector('[data-test-id="actions-menu-button"] button') ||
      item.querySelector("button");
    if (!btn) throw new Error("no menu button");
    btn.click();
    const del = await waitFor(
      () =>
        [...document.querySelectorAll('[data-test-id="delete-button"]')].find(
          (el) => el.getBoundingClientRect().width > 0
        ),
      3000
    );
    if (!del) throw new Error("no delete menu item");
    del.click();
    const confirmBtn = await waitFor(() => {
      const dlg = [...document.querySelectorAll("mat-dialog-container")].find(
        (d) => d.getBoundingClientRect().width > 0
      );
      if (!dlg) return null;
      return [...dlg.querySelectorAll("button")].find((b) => b.innerText.trim() === "删除");
    }, 3000);
    if (!confirmBtn) throw new Error("no confirm dialog");
    confirmBtn.click();
    const gone = await waitFor(
      () => !document.querySelector(`${ITEM_SEL}[data-conversation-id="${id}"]`),
      5000
    );
    if (!gone) throw new Error("item still present");
    await sleep(150);
  }

  async function deleteSelected() {
    if (deleting) return;
    const ids = [...selected];
    if (!ids.length) return;
    const titles = ids
      .slice(0, 5)
      .map((id) => {
        const it = document.querySelector(`${ITEM_SEL}[data-conversation-id="${id}"]`);
        const t = it?.querySelector(".title-text")?.textContent?.trim() || id;
        return t.length > 30 ? t.slice(0, 30) + "…" : t;
      });
    const ok = await showModal((box, close) => {
      box.appendChild(h("h3", null, `删除 ${ids.length} 个对话？`));
      const list = h("p");
      titles.forEach((t) => list.appendChild(h("div", null, "· " + t)));
      if (ids.length > 5) list.appendChild(h("div", null, "…"));
      box.appendChild(list);
      box.appendChild(h("p", null, "此操作不可恢复。"));
      const actions = h("div", { class: "gtk-actions" });
      const bCancel = h("button", { class: "gtk-btn" }, "取消");
      bCancel.onclick = () => close(false);
      const bOk = h("button", { class: "gtk-btn gtk-danger" }, "删除");
      bOk.onclick = () => close(true);
      actions.append(bCancel, bOk);
      box.appendChild(actions);
    });
    if (!ok) return;

    deleting = true;
    let done = 0;
    const failed = [];
    try {
      for (let i = 0; i < ids.length; i++) {
        progressText = `删除中 ${i + 1}/${ids.length}`;
        updateToolbar(true);
        try {
          await deleteOne(ids[i]);
          done++;
          selected.delete(ids[i]);
        } catch (err) {
          failed.push(ids[i]);
          console.warn("[gemini-toolkit] 删除失败", ids[i], err);
        }
        syncItems();
      }
    } finally {
      deleting = false;
      progressText = failed.length ? `已删除 ${done} 个，失败 ${failed.length} 个` : `已删除 ${done} 个`;
      syncItems();
      updateToolbar(true);
      setTimeout(() => {
        if (!deleting) {
          progressText = "";
          updateToolbar(true);
        }
      }, 4000);
    }
  }

  /* ================= 设置面板 ================= */
  function openSettings() {
    showModal((box, close) => {
      box.appendChild(h("h3", null, "Gemini 工具箱设置"));
      const rowMode = h("div", { class: "gtk-row" });
      rowMode.appendChild(h("span", null, "固定模型"));
      const selMode = h("select", { "data-k": "mode" });
      for (const m of MODES) {
        const opt = h("option", { value: m.key }, `${m.label}（${m.key === "Auto" ? "自动" : m.key}）`);
        if (m.key === cfg.mode) opt.selected = true;
        selMode.appendChild(opt);
      }
      rowMode.appendChild(selMode);
      box.appendChild(rowMode);
      const rowLv = h("div", { class: "gtk-row" });
      rowLv.appendChild(h("span", null, "思考等级"));
      const selLv = h("select", { "data-k": "thinking" });
      for (const l of LEVELS) {
        const opt = h("option", { value: l }, l);
        if (l === cfg.thinking) opt.selected = true;
        selLv.appendChild(opt);
      }
      rowLv.appendChild(selLv);
      box.appendChild(rowLv);
      const actions = h("div", { class: "gtk-actions" });
      const bCancel = h("button", { class: "gtk-btn" }, "取消");
      bCancel.onclick = () => close(null);
      const bSave = h("button", { class: "gtk-btn" }, "保存");
      bSave.onclick = () => {
        cfg = {
          mode: selMode.value,
          thinking: selLv.value,
        };
        store.set("cfg", cfg);
        close(true);
        setTimeout(ensurePinned, 200);
      };
      actions.append(bCancel, bSave);
      box.appendChild(actions);
    });
  }
  try {
    if (typeof GM_registerMenuCommand === "function") {
      GM_registerMenuCommand("设置固定模型与思考等级", openSettings);
    }
  } catch (e) {}

  /* ================= 监听 DOM 变化，注入工具条与复选框 ================= */
  let moTimer = null;
  function scheduleSync() {
    if (moTimer) return;
    moTimer = setTimeout(() => {
      moTimer = null;
      try {
        updateToolbar();
        syncItems();
      } catch (e) {}
    }, 120);
  }
  const mo = new MutationObserver(scheduleSync);
  mo.observe(document.body, { childList: true, subtree: true });
  scheduleSync();
})();
