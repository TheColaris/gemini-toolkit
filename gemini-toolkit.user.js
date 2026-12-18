// ==UserScript==
// @name         Gemini 工具箱：固定模型/思考等级 + 多选删除会话
// @namespace    https://gemini.google.com/
// @version      0.3.2
// @description  1) 固定 Gemini 的模型与思考等级；2) 侧边栏多选/Shift 区间选择会话并批量删除；3) 右下角竖向额度卡（倒计时/点击看用量/≥90% 通知）；4) 输入框上方提示词模板快捷条
// @match        https://gemini.google.com/*
// @updateURL    https://raw.githubusercontent.com/TheColaris/gemini-toolkit/main/gemini-toolkit.user.js
// @downloadURL  https://raw.githubusercontent.com/TheColaris/gemini-toolkit/main/gemini-toolkit.user.js
// @run-at       document-idle
// @grant        GM_getValue
// @grant        GM_setValue
// @grant        GM_registerMenuCommand
// ==/UserScript==

(function () {
  "use strict";
  // 防重入:同一文档只运行一份(ego 注入/管理器重复注入保护)
  if (window.__GTK_ACTIVE__) return;
  window.__GTK_ACTIVE__ = true;

  /* ===== 跨 world 单例租约 =====
   * Tampermonkey(isolated world)与本脚本(main world 注入/普通 userscript)互相看不见 window 变量,
   * 两实例会互相拆对方注入的 UI。用 documentElement 上的 DOM 属性当锁——两个 world 共享 DOM,都能看见。
   * 后到者发现租约被占(3 秒内有心跳)则不启用多选 UI,只保留无冲突的额度条/固定模型。
   */
  const LEASE_KEY = "data-gtk-lease";
  const HEARTBEAT_MS = 3000;
  const now = () => Date.now();
  let iOwnLease = false;
  function tryAcquireLease() {
    if (iOwnLease) return true; // 已持有(心跳是自己的),不能判成「别人占用」
    const root = document.documentElement;
    const raw = root.getAttribute(LEASE_KEY);
    if (raw) {
      const t = parseInt(raw, 10);
      if (!isNaN(t) && now() - t < HEARTBEAT_MS + 1000) return false; // 别人持有且心跳新鲜
    }
    root.setAttribute(LEASE_KEY, String(now()));
    iOwnLease = true;
    return true;
  }
  function heartbeatLease() {
    if (iOwnLease) document.documentElement.setAttribute(LEASE_KEY, String(now()));
  }
  setInterval(heartbeatLease, HEARTBEAT_MS);
  heartbeatLease();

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
  const DEFAULT_CFG = { mode: "Neon", thinking: "高", notify: false };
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
  // 关闭脚本自己打开的模式菜单：找菜单项失败时兜底，不能把菜单留在屏幕上（否则每 1.5s 被重新打开，页面像卡死）
  async function closeModeMenu() {
    if (!visibleModeMenu()) return;
    try {
      const ae = document.activeElement;
      if (ae && ae.dispatchEvent) {
        ae.dispatchEvent(new KeyboardEvent("keydown", { key: "Escape", code: "Escape", keyCode: 27, bubbles: true }));
      }
    } catch (e) {}
    await sleep(120);
    if (!visibleModeMenu()) return;
    const btn = document.querySelector(MODE_BTN);
    if (btn) btn.click(); // 菜单触发器，再点一次收起
    await sleep(120);
    if (visibleModeMenu()) document.body.click();
    await sleep(120);
  }
  async function applyMode(key) {
    const menu = await openModeMenu();
    if (!menu) return false;
    const info = modeInfo(key);
    const item = [...menu.querySelectorAll("gem-menu-item")].find((it) => {
      const t = (it.innerText || "").replace(/\s+/g, " ");
      return t.includes(info.match) || t.includes(info.label);
    });
    if (!item) {
      await closeModeMenu();
      return false;
    }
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
    if (!entry) {
      await closeModeMenu(); // 任务模式等场景没有思考等级入口
      return false;
    }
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
    if (!opt) {
      await closeModeMenu();
      return false;
    }
    opt.click();
    await sleep(400);
    return true;
  }

  // 输入区分段按钮「任务」(data-value=40)选中 = 任务模式,该模式没有思考等级入口。
  // 不能靠 aria 里带不带等级来判断:对话模式刚加载或等级未设时 aria 同样不带等级。
  function inTaskMode() {
    const seg = document.querySelector('gem-segmented-button[data-value="40"]');
    if (!seg) return false;
    return (
      seg.className.includes("gem-segmented-button-selected") ||
      !!seg.querySelector('button[aria-pressed="true"]')
    );
  }
  let pinRunning = false;
  let pinRetryAfter = 0; // 固定失败后的冷却，避免菜单被反复打开/关闭
  async function ensurePinned() {
    if (pinRunning) return;
    if (Date.now() < pinRetryAfter) return;
    if (visibleModeMenu()) return; // 用户/脚本正开着菜单，不打扰
    const btn = document.querySelector(MODE_BTN);
    const cur = parseCurrent(btn);
    if (!cur) return;
    const wantMode = cfg.mode;
    const wantLevel = cfg.thinking;
    const modeOk = modeMatches(cur.mode, wantMode);
    const levelApplicable = !inTaskMode();
    const levelOk = !wantLevel || !levelApplicable || cur.level === wantLevel;
    if (modeOk && levelOk) return;

    pinRunning = true;
    let ok = true;
    try {
      if (!modeOk) ok = await applyMode(wantMode);
      const cur2 = parseCurrent(document.querySelector(MODE_BTN));
      if (ok && wantLevel && !inTaskMode() && cur2 && cur2.level !== wantLevel) ok = await applyLevel(wantLevel);
    } finally {
      pinRunning = false;
      if (!ok) pinRetryAfter = Date.now() + 30000;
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

  // 跨 world 单例:租约被另一实例持有(心跳新鲜)或页面上已存在别的实例注入的工具条
  // (旧版本没有租约概念,只能靠 DOM 痕迹识别)时,本实例不启用多选 UI,
  // 只保留固定模型与额度条(两者不注入侧边栏 DOM,无冲突)。
  // 注意:evaluateLease 引用 toolbarEl,其声明在下方 —— 启动调用统一放在 IIFE 尾部。
  let leaseDenied = false;
  function foreignToolbarPresent() {
    // 我还没注入时,页面上任何 .gtk-toolbar 都是别人家的
    return !!document.querySelector(".gtk-toolbar");
  }
  function evaluateLease() {
    if (toolbarEl && toolbarEl.isConnected) return; // 已在位,不反复横跳
    if (!tryAcquireLease() || foreignToolbarPresent()) {
      leaseDenied = true;
      return;
    }
    leaseDenied = false;
    scheduleSync(); // 持有租约但工具条掉线:主动重建(不单靠 MutationObserver)
  }
  let selectMode = false;
  const selected = new Set();
  let lastCheckedId = null; // Shift 区间选择的锚点
  let pendingShift = false; // change 事件拿不到 shiftKey,由 click 捕获阶段记录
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
    .gtk-quotas { position:fixed; right:12px; bottom:12px; z-index:2147482000; display:flex; flex-direction:column; width:132px; box-sizing:border-box; padding:8px 10px; font:11px/1.35 system-ui,sans-serif; background:Canvas; color:CanvasText; border:1px solid rgba(128,128,128,.28); border-radius:12px; box-shadow:0 2px 10px rgba(0,0,0,.16); opacity:.92; text-decoration:none; cursor:pointer; transition:opacity .15s, box-shadow .15s; }
    .gtk-quotas:hover { opacity:1; box-shadow:0 4px 16px rgba(0,0,0,.24); }
    .gtk-quota { display:flex; flex-direction:column; gap:4px; }
    .gtk-qhead { display:flex; align-items:baseline; justify-content:space-between; gap:6px; }
    .gtk-qlabel { opacity:.65; }
    .gtk-qpct { font-weight:600; font-size:12px; font-variant-numeric:tabular-nums; white-space:nowrap; }
    .gtk-qused { font-weight:400; font-size:10px; opacity:.55; margin-right:2px; }
    .gtk-qbar { position:relative; height:4px; border-radius:2px; background:rgba(128,128,128,.22); overflow:hidden; }
    .gtk-qfill { position:absolute; top:0; bottom:0; left:0; width:0%; background:#1a73e8; border-radius:2px; transition:width .3s; }
    .gtk-quota.gtk-low .gtk-qfill { background:#d93025; }
    .gtk-quota.gtk-low .gtk-qpct { color:#d93025; }
    .gtk-qreset { font-size:10px; opacity:.55; font-variant-numeric:tabular-nums; white-space:nowrap; }
    .gtk-qsep { height:1px; background:rgba(128,128,128,.18); margin:6px 0; }
    .gtk-quotas .gtk-qhint { opacity:.6; }
    @media (prefers-color-scheme: dark) { .gtk-qfill { background:#8ab4f8; } }
    .gtk-promptbar { display:flex; flex-wrap:wrap; align-items:center; gap:6px; padding:0 2px 8px; }
    .gtk-pchip { font:12px/1.6 system-ui,sans-serif; padding:2px 10px; border-radius:999px; border:1px solid rgba(128,128,128,.35); background:transparent; color:inherit; cursor:pointer; max-width:220px; white-space:nowrap; overflow:hidden; text-overflow:ellipsis; }
    .gtk-pchip:hover { background:rgba(128,128,128,.15); }
    .gtk-pchip.gtk-padd { border-style:dashed; opacity:.75; }
    .gtk-modal-backdrop { position:fixed; inset:0; background:rgba(0,0,0,.45); display:flex; align-items:center; justify-content:center; z-index:2147483000; }
    .gtk-modal { background:Canvas; color:CanvasText; border-radius:12px; padding:16px 18px; min-width:260px; max-width:420px; box-shadow:0 8px 30px rgba(0,0,0,.35); font:14px/1.5 system-ui,sans-serif; }
    .gtk-modal h3 { margin:0 0 8px; font-size:15px; }
    .gtk-modal p { margin:0 0 10px; opacity:.85; font-size:13px; word-break:break-all; }
    .gtk-modal .gtk-row { display:flex; align-items:center; gap:8px; margin:8px 0; }
    .gtk-modal .gtk-row label { font-size:13px; cursor:pointer; }
    .gtk-modal input[type="checkbox"] { margin:0; accent-color:#1a73e8; }
    .gtk-modal select { font:inherit; padding:2px 6px; }
    .gtk-modal .gtk-actions { display:flex; justify-content:flex-end; gap:8px; margin-top:14px; }
    .gtk-modal.gtk-wide { width:min(520px, 92vw); max-width:none; max-height:80vh; overflow:auto; }
    .gtk-plist { display:flex; flex-direction:column; gap:8px; max-height:46vh; overflow:auto; margin:8px 0; }
    .gtk-prow { display:flex; flex-direction:column; gap:6px; padding:8px; border:1px solid rgba(128,128,128,.25); border-radius:8px; }
    .gtk-prowhead { display:flex; gap:6px; align-items:center; }
    .gtk-prowhead input { flex:1; }
    .gtk-prow input, .gtk-prow textarea { font:13px/1.4 system-ui,sans-serif; padding:4px 6px; border:1px solid rgba(128,128,128,.4); border-radius:6px; background:transparent; color:inherit; box-sizing:border-box; }
    .gtk-prow input { width:100%; }
    .gtk-prow textarea { width:100%; min-height:52px; resize:vertical; }
  `;
  document.head.appendChild(styleEl);

  function updateToolbar(force) {
    // 清掉游离/重复的旧工具条
    for (const el of document.querySelectorAll(".gtk-toolbar")) {
      if (el !== toolbarEl) el.remove();
    }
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

  // 按可见顺序取当前已加载的会话 id 列表
  function loadedIds() {
    return [...document.querySelectorAll(ITEM_SEL)].map((it) => it.getAttribute("data-conversation-id"));
  }
  // Shift 区间选择：从锚点 lastCheckedId 到 id 之间全部设为 target 状态
  function rangeSelect(id, targetOn) {
    const ids = loadedIds();
    const i1 = ids.indexOf(lastCheckedId);
    const i2 = ids.indexOf(id);
    if (i1 === -1 || i2 === -1) {
      if (targetOn) selected.add(id);
      else selected.delete(id);
      return;
    }
    const [a, b] = i1 < i2 ? [i1, i2] : [i2, i1];
    for (let i = a; i <= b; i++) {
      if (targetOn) selected.add(ids[i]);
      else selected.delete(ids[i]);
    }
  }

  // 选择模式下点击整行 = 勾选/取消（不跳转会话）
  document.addEventListener(
    "click",
    (e) => {
      if (!selectMode || deleting) return;
      const item = e.target.closest ? e.target.closest(ITEM_SEL) : null;
      if (!item) return;
      if (e.target.closest(".gtk-check")) {
        // checkbox 点击:change 事件拿不到 shiftKey,先记下来
        pendingShift = e.shiftKey;
        return; // 让 checkbox 自己处理
      }
      e.preventDefault();
      e.stopPropagation();
      const id = item.getAttribute("data-conversation-id");
      const turnOn = !selected.has(id);
      if (e.shiftKey && lastCheckedId) rangeSelect(id, turnOn);
      else if (turnOn) selected.add(id);
      else selected.delete(id);
      lastCheckedId = id;
      syncItems();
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
      const shift = pendingShift;
      pendingShift = false;
      if (shift && lastCheckedId) rangeSelect(id, t.checked);
      else if (t.checked) selected.add(id);
      else selected.delete(id);
      lastCheckedId = id;
      syncItems();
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

  /* ================= 功能三：右下角竖向额度卡 ================= */
  // 数据源:/usage 页 HTML 内嵌的 pools JSON(BOQ 转义,反斜杠层数不定,用宽松正则)
  const QUOTA_REFRESH_MS = 5 * 60 * 1000; // 每 5 分钟拉一次
  const QUOTA_TICK_MS = 30 * 1000; // 倒计时每 30 秒重画
  const QUOTA_POOLS = [
    { key: "GXU_FIVE_HOURLY", label: "5小时" },
    { key: "GXU_WEEKLY", label: "每周" },
  ];
  let quotaEl = null;
  let quotaTimer = null;
  let quotaTickTimer = null;
  let lastQuotas = null;
  const quotaNotified = {}; // 已通知过的 pool|reset 组合，避免重复弹桌面通知

  async function fetchQuotas() {
    try {
      const html = await fetch("/usage", { credentials: "include" }).then((r) => r.text());
      const poolRe =
        /poolType[\\]*" *: *[\\]*" *(GXU_WEEKLY|GXU_FIVE_HOURLY|BOUNDED_CAP_DAILY)[\\]*" *, *[\\]*"percentageUsed[\\]*" *: *([0-9.]+)/g;
      const found = {};
      let m;
      while ((m = poolRe.exec(html)) !== null) {
        const seg = html.slice(m.index, m.index + 400);
        const cr = seg.match(/remainingCredits[\\]*" *: *[\\]*" *([0-9]+)/);
        const rf = seg.match(/windowRefreshesAt[\\]*" *: *[\\]*" *([^"\\]+)/);
        const rec = { pct: parseFloat(m[2]), credits: cr ? parseInt(cr[1], 10) : null, refresh: rf ? rf[1] : null };
        // 同类型可能出现两次(转义层级不同的两份快照),取百分比更大的一份(更"新"的用量)
        if (!found[m[1]] || rec.pct > found[m[1]].pct) found[m[1]] = rec;
      }
      return found;
    } catch (e) {
      return null;
    }
  }
  function fmtReset(iso) {
    if (!iso) return "";
    const d = new Date(iso);
    if (isNaN(d.getTime())) return "";
    const now = new Date();
    const sameDay = d.toDateString() === now.toDateString();
    const hm = d.toLocaleTimeString("zh-CN", { hour: "2-digit", minute: "2-digit", hour12: false });
    if (sameDay) return hm;
    return `${d.getMonth() + 1}/${d.getDate()} ${hm}`;
  }
  // 距重置还剩多久："1小时22分后重置" / "3天2小时后重置"
  function fmtCountdown(iso) {
    if (!iso) return "";
    const t = new Date(iso).getTime();
    if (isNaN(t)) return "";
    const ms = t - Date.now();
    if (ms <= 0) return "即将重置";
    const min = Math.floor(ms / 60000);
    if (min < 1) return "1 分钟内重置";
    if (min < 60) return `${min} 分钟后重置`;
    const h = Math.floor(min / 60);
    const m = min % 60;
    if (h < 24) return m ? `${h} 小时 ${m} 分后重置` : `${h} 小时后重置`;
    const d = Math.floor(h / 24);
    const hh = h % 24;
    return hh ? `${d} 天 ${hh} 小时后重置` : `${d} 天后重置`;
  }
  function maybeNotifyQuota(found) {
    if (!cfg.notify) return;
    if (typeof Notification === "undefined" || Notification.permission !== "granted") return;
    for (const { key, label } of QUOTA_POOLS) {
      const rec = found[key];
      if (!rec) continue;
      const pct = Math.round(rec.pct * 100);
      if (pct < 90) continue;
      const sig = key + "|" + (rec.refresh || "");
      if (quotaNotified[sig]) continue;
      quotaNotified[sig] = true;
      try {
        new Notification("Gemini 额度提醒", {
          body: `${label}额度已用 ${pct}%${rec.refresh ? "，" + fmtReset(rec.refresh) + " 重置" : ""}`,
          tag: "gtk-quota-" + key,
        });
      } catch (e) {}
    }
  }
  function renderQuotas(found) {
    // 清掉游离/重复的旧额度卡
    for (const el of document.querySelectorAll(".gtk-quotas")) {
      if (el !== quotaEl) el.remove();
    }
    if (!quotaEl || !quotaEl.isConnected) {
      quotaEl = h("a", {
        class: "gtk-quotas",
        href: "/usage",
        target: "_blank",
        rel: "noopener",
        title: "点击查看用量详情",
      });
      document.body.appendChild(quotaEl);
    }
    quotaEl.replaceChildren();
    if (!found) {
      quotaEl.appendChild(h("div", { class: "gtk-quota gtk-qhint" }, "额度获取失败"));
      return;
    }
    let first = true;
    for (const { key, label } of QUOTA_POOLS) {
      const rec = found[key];
      if (!rec) continue;
      const pct = Math.round(rec.pct * 100);
      if (!first) quotaEl.appendChild(h("div", { class: "gtk-qsep" }));
      first = false;
      const block = h("div", { class: "gtk-quota" + (pct >= 90 ? " gtk-low" : "") });
      const head = h("div", { class: "gtk-qhead" });
      head.appendChild(h("span", { class: "gtk-qlabel" }, label));
      const pctEl = h("span", { class: "gtk-qpct" });
      pctEl.appendChild(h("span", { class: "gtk-qused" }, "已用"));
      pctEl.appendChild(document.createTextNode(pct + "%"));
      head.appendChild(pctEl);
      block.appendChild(head);
      const bar = h("div", { class: "gtk-qbar" });
      const fill = h("span", { class: "gtk-qfill" });
      fill.style.width = pct + "%";
      bar.appendChild(fill);
      block.appendChild(bar);
      const resetTxt = rec.refresh ? fmtCountdown(rec.refresh) : "";
      if (resetTxt) block.appendChild(h("div", { class: "gtk-qreset" }, resetTxt));
      block.title = [rec.credits != null ? `剩余额度 ${rec.credits}` : "", rec.refresh ? `重置时间 ${fmtReset(rec.refresh)}` : ""]
        .filter(Boolean)
        .join(" · ");
      quotaEl.appendChild(block);
    }
    if (!quotaEl.childElementCount) quotaEl.appendChild(h("div", { class: "gtk-quota gtk-qhint" }, "暂无额度数据"));
  }
  async function refreshQuotas() {
    const found = await fetchQuotas();
    if (found) {
      lastQuotas = found;
      renderQuotas(found);
      maybeNotifyQuota(found);
    } else if (!lastQuotas) {
      renderQuotas(null);
    }
  }
  function scheduleQuotas() {
    refreshQuotas();
    if (quotaTimer) clearInterval(quotaTimer);
    quotaTimer = setInterval(refreshQuotas, QUOTA_REFRESH_MS);
    if (quotaTickTimer) clearInterval(quotaTickTimer);
    quotaTickTimer = setInterval(() => {
      if (lastQuotas) renderQuotas(lastQuotas); // 只重画倒计时，不重新拉数据
    }, QUOTA_TICK_MS);
  }

  /* ================= 功能四：提示词模板快捷条 ================= */
  let promptBarEl = null;
  let promptBarSig = "";

  function getPrompts() {
    const v = store.get("prompts", []);
    if (!Array.isArray(v)) return [];
    return v.filter((p) => p && typeof p.name === "string" && typeof p.text === "string" && p.name.trim() && p.text.trim());
  }
  function findEditor() {
    return (
      document.querySelector('div[contenteditable="true"][aria-label*="输入提示"]') ||
      document.querySelector("rich-textarea .ql-editor") ||
      document.querySelector('div[contenteditable="true"][role="textbox"]')
    );
  }
  // 把模板文本追加到输入框末尾（走 execCommand 触发 Quill/Angular 的 input 事件同步状态）
  function insertPromptText(text) {
    const ed = findEditor();
    if (!ed) return false;
    ed.focus();
    try {
      const sel = window.getSelection();
      const range = document.createRange();
      range.selectNodeContents(ed);
      range.collapse(false);
      sel.removeAllRanges();
      sel.addRange(range);
    } catch (e) {}
    const payload = (ed.textContent || "").trim() ? "\n" + text : text;
    let ok = false;
    try {
      ok = document.execCommand("insertText", false, payload);
    } catch (e) {}
    if (!ok) {
      try {
        const sel = window.getSelection();
        if (!sel.rangeCount) return false;
        const range = sel.getRangeAt(0);
        const tn = document.createTextNode(payload);
        range.insertNode(tn);
        range.setStartAfter(tn);
        range.collapse(true);
        sel.removeAllRanges();
        sel.addRange(range);
        ed.dispatchEvent(new InputEvent("input", { bubbles: true, inputType: "insertText", data: payload }));
        ok = true;
      } catch (e) {
        return false;
      }
    }
    return ok;
  }

  function openPromptManager() {
    showModal((box, close) => {
      box.classList.add("gtk-wide");
      box.appendChild(h("h3", null, "提示词模板"));
      box.appendChild(h("p", null, "点击快捷条上的模板按钮，会把内容追加到输入框末尾。"));
      const list = h("div", { class: "gtk-plist" });
      const addRow = (name = "", text = "") => {
        const row = h("div", { class: "gtk-prow" });
        const head = h("div", { class: "gtk-prowhead" });
        const inName = h("input", { type: "text", placeholder: "名称（显示在快捷条上）", maxlength: "24" });
        inName.value = name;
        const bDel = h("button", { class: "gtk-btn gtk-danger" }, "删除");
        bDel.onclick = () => row.remove();
        head.append(inName, bDel);
        const ta = h("textarea", { placeholder: "模板内容" });
        ta.value = text;
        row.append(head, ta);
        list.appendChild(row);
      };
      getPrompts().forEach((p) => addRow(p.name, p.text));
      box.appendChild(list);
      const bAdd = h("button", { class: "gtk-btn" }, "＋ 添加模板");
      bAdd.onclick = () => {
        addRow();
        list.lastElementChild?.querySelector("input")?.focus();
      };
      box.appendChild(bAdd);
      const actions = h("div", { class: "gtk-actions" });
      const bCancel = h("button", { class: "gtk-btn" }, "取消");
      bCancel.onclick = () => close(null);
      const bSave = h("button", { class: "gtk-btn" }, "保存");
      bSave.onclick = () => {
        const out = [];
        for (const row of list.querySelectorAll(".gtk-prow")) {
          const name = row.querySelector("input").value.trim();
          const text = row.querySelector("textarea").value.replace(/\s+$/, "");
          if (name && text.trim()) out.push({ name, text });
        }
        store.set("prompts", out);
        close(out);
      };
      actions.append(bCancel, bSave);
      box.appendChild(actions);
    }).then((saved) => {
      if (saved) renderPromptBar(true);
    });
  }

  function renderPromptBar(force) {
    const cont = document.querySelector(".input-area-container");
    if (!cont) {
      if (promptBarEl) {
        promptBarEl.remove();
        promptBarEl = null;
        promptBarSig = "";
      }
      return;
    }
    const prompts = getPrompts();
    const sig = JSON.stringify(prompts);
    const inPlace = promptBarEl && promptBarEl.isConnected && promptBarEl.parentElement === cont && cont.firstElementChild === promptBarEl;
    if (!force && inPlace && sig === promptBarSig) return;
    // 清掉游离/重复的旧快捷条
    for (const el of document.querySelectorAll(".gtk-promptbar")) {
      if (el !== promptBarEl) el.remove();
    }
    if (!promptBarEl) promptBarEl = h("div", { class: "gtk-promptbar" });
    if (!inPlace) cont.insertBefore(promptBarEl, cont.firstChild);
    promptBarSig = sig;
    promptBarEl.replaceChildren();
    for (const p of prompts) {
      const b = h("button", { class: "gtk-pchip", type: "button" }, p.name);
      b.title = p.text;
      b.onclick = (e) => {
        e.preventDefault();
        e.stopPropagation();
        insertPromptText(p.text);
      };
      promptBarEl.appendChild(b);
    }
    const bAdd = h("button", { class: "gtk-pchip gtk-padd", type: "button" }, prompts.length ? "＋ 提示词" : "＋ 添加提示词");
    bAdd.onclick = (e) => {
      e.preventDefault();
      e.stopPropagation();
      openPromptManager();
    };
    promptBarEl.appendChild(bAdd);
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
      const rowNotify = h("div", { class: "gtk-row" });
      const chkNotify = h("input", { type: "checkbox", id: "gtk-notify" });
      chkNotify.checked = !!cfg.notify;
      const lblNotify = h("label", { for: "gtk-notify" }, "额度 ≥90% 时桌面通知");
      rowNotify.append(chkNotify, lblNotify);
      box.appendChild(rowNotify);
      const actions = h("div", { class: "gtk-actions" });
      const bCancel = h("button", { class: "gtk-btn" }, "取消");
      bCancel.onclick = () => close(null);
      const bSave = h("button", { class: "gtk-btn" }, "保存");
      bSave.onclick = () => {
        const notify = chkNotify.checked;
        cfg = {
          mode: selMode.value,
          thinking: selLv.value,
          notify,
        };
        store.set("cfg", cfg);
        if (notify && typeof Notification !== "undefined" && Notification.permission === "default") {
          try {
            Notification.requestPermission();
          } catch (e) {}
        }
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
      GM_registerMenuCommand("管理提示词模板", openPromptManager);
    }
  } catch (e) {}

  /* ================= 监听 DOM 变化，注入工具条与复选框 ================= */
  let moTimer = null;
  function scheduleSync() {
    if (moTimer) return;
    moTimer = setTimeout(() => {
      moTimer = null;
      try {
        if (!leaseDenied) {
          updateToolbar();
          syncItems();
        }
      } catch (e) {}
      try {
        renderPromptBar(); // 快捷条不依赖租约：旧版实例没有此功能，不会冲突
      } catch (e) {}
    }, 120);
  }
  const mo = new MutationObserver(scheduleSync);
  mo.observe(document.body, { childList: true, subtree: true });
  evaluateLease(); // 先判租约(决定 leaseDenied),再启动同步与定时重查
  setInterval(evaluateLease, 5000);
  scheduleSync();
  scheduleQuotas();
})();
