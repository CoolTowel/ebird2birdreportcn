const $ = (id) => document.getElementById(id);

function setStatus(msg) {
  $("status").textContent = msg || "";
}

let selectedChecklistUrl = "";
let currentDisplayRows = [];
let revisions = new Map(); // rowIndex -> { zhengCn, zhengLatin }
let excludedFromExport = new Set(); // rowIndex -> 不输出到 xls
let checklistViewVersion = 0;

function formatNowForFileName() {
  const d = new Date();
  const yyyy = d.getFullYear();
  const mm = String(d.getMonth() + 1).padStart(2, "0");
  const dd = String(d.getDate()).padStart(2, "0");
  const hh = String(d.getHours()).padStart(2, "0");
  const mi = String(d.getMinutes()).padStart(2, "0");
  const ss = String(d.getSeconds()).padStart(2, "0");
  return `${yyyy}${mm}${dd}_${hh}${mi}${ss}`;
}

function buildExportRows(rows, revMap, excludedSet) {
  if (!Array.isArray(rows)) return [];
  const rev = revMap || new Map();
  const excluded = excludedSet || new Set();
  const result = [];
  rows.forEach((r, idx) => {
    if (excluded.has(idx)) return;
    const t = Number(r?.matchType);
    let chineseName = "";
    let count = r.countDisplay ?? r.countRaw ?? "";
    if (count === "1 (X)") count = "1";
    if (rev.has(idx)) {
      chineseName = rev.get(idx).zhengCn || "";
    } else if (t === 1 || t === 2 || t === 3 || t === 5) {
      chineseName = r.zhengCn || "";
    }
    if (chineseName) result.push({ chineseName, count });
  });
  return result;
}

function buildFileName(csvMeta) {
  const cm = csvMeta || {};
  const datePart = cm.date || "";
  const timePart = cm.startTime || "";
  const loc = cm.location || "";

  let timeFormatted = "";
  if (timePart) {
    const parts = timePart.split(":");
    const hh = (parts[0] || "").padStart(2, "0");
    const mi = (parts[1] || "00").padStart(2, "0");
    timeFormatted = `${hh}时${mi}分`;
  }

  const nameParts = [datePart, timeFormatted, loc].filter(Boolean);
  const stem = nameParts.length > 0
    ? nameParts.join("_")
    : `ebird_${formatNowForFileName()}`;
  return `${stem}.xls`;
}

function normalizeEbirdText(text) {
  return String(text ?? "")
    .trim()
    .replace(/[\u00a0\u202f]/g, " ")
    .replace(/\s+/g, " ");
}

function parseChecklistDate(dateStr) {
  const s = normalizeEbirdText(dateStr);
  const m = s.match(/^(\d{4})\s*年\s*(\d{1,2})\s*月\s*(\d{1,2})\s*日$/);
  if (!m) return null;
  const date = new Date(Number(m[1]), Number(m[2]) - 1, Number(m[3]));
  if (date.getFullYear() !== Number(m[1]) || date.getMonth() !== Number(m[2]) - 1 || date.getDate() !== Number(m[3])) return null;
  return {
    y: m[1],
    mo: String(m[2]).padStart(2, "0"),
    d: String(m[3]).padStart(2, "0")
  };
}

function parseChecklistStartTime(timeStr) {
  const s = normalizeEbirdText(timeStr).replace(/：/g, ":");
  if (!s) return null;

  let h;
  let mi;
  let isPM = false;
  let is12Hour = false;

  let m = s.match(/^(\d{1,2}):(\d{2})\s*([AP]\.?M\.?)$/i);
  if (m) {
    h = parseInt(m[1], 10);
    mi = m[2];
    isPM = m[3].replace(/\./g, "").toUpperCase() === "PM";
    is12Hour = true;
  } else {
    m = s.match(/^(上午|下午)\s*(\d{1,2}):(\d{2})$/);
    if (m) {
      h = parseInt(m[2], 10);
      mi = m[3];
      isPM = m[1] === "下午";
      is12Hour = true;
    } else {
      m = s.match(/^(\d{1,2}):(\d{2})$/);
      if (m) {
        h = parseInt(m[1], 10);
        mi = m[2];
      }
    }
  }

  if (h == null) return null;
  if (Number(mi) > 59 || (is12Hour ? h < 1 || h > 12 : h > 23)) return null;
  if (is12Hour) {
    if (isPM && h !== 12) h += 12;
    if (!isPM && h === 12) h = 0;
  }
  return {
    hours: h,
    minutes: parseInt(mi, 10),
    text: `${String(h).padStart(2, "0")}:${mi}`
  };
}

function parseDuration(durStr) {
  const s = normalizeEbirdText(durStr).replace(/（/g, "(").replace(/）/g, ")");
  if (!s) return { hours: 0, minutes: 0 };
  let hours = 0, minutes = 0;
  // "2 小時(s), 25 分(s)" / "9 小时, 20 分钟" / "2 hour(s), 30 minute(s)"
  const hMatch = s.match(/(\d+(?:\.\d+)?)\s*(?:小時|小时|hours?|hrs?|h)(?:\(s\))?/i);
  if (hMatch) {
    const parsedHours = Number(hMatch[1]);
    hours = Math.floor(parsedHours);
    minutes += Math.round((parsedHours - hours) * 60);
  }
  const mMatch = s.match(/(\d+)\s*(?:分鐘|分钟|minute[s]?|mins?|分|m)(?:\(s\))?/i);
  if (mMatch) minutes += parseInt(mMatch[1], 10);
  return { hours, minutes };
}

async function fillTimeAndUpload(cm, reportStatus = setStatus) {
  // 在任何异步操作前固定本次上传内容，避免操作期间修订或切换清单导致串单。
  const exportRows = buildExportRows(currentDisplayRows, revisions, excludedFromExport);
  if (exportRows.length === 0) {
    reportStatus("没有可导出的鸟种记录。");
    return;
  }
  if (typeof XLSX === "undefined" || !XLSX.utils) {
    reportStatus("上传失败：SheetJS 未加载，请检查后重试。");
    return;
  }
  // 1. 解析日期: "2026年03月15日" / "2026年3月15日" → "2026-03-15"
  const parsedDate = parseChecklistDate(cm.date || "");
  if (!parsedDate) {
    reportStatus("无法解析日期，请检查 eBird 清单数据。");
    return;
  }
  const { y, mo, d } = parsedDate;
  const parsedStart = parseChecklistStartTime(cm.startTime || "");
  if (!parsedStart) {
    reportStatus("无法解析开始时间，请检查 eBird 清单数据。");
    return;
  }
  const startTimePart = parsedStart.text;
  const startDateTime = `${y}-${mo}-${d} ${startTimePart}`;

  // 2. 解析持续时间，计算结束时间
  const dur = parseDuration(cm.duration || "");
  if (dur.hours === 0 && dur.minutes === 0) {
    reportStatus("无法解析持续时间，请检查 eBird 清单数据。");
    return;
  }
  const startDate = new Date(Number(y), Number(mo) - 1, Number(d), parsedStart.hours, parsedStart.minutes);
  startDate.setMinutes(startDate.getMinutes() + dur.hours * 60 + dur.minutes);
  const endDateTime = [
    startDate.getFullYear(),
    "-", String(startDate.getMonth() + 1).padStart(2, "0"),
    "-", String(startDate.getDate()).padStart(2, "0"),
    " ", String(startDate.getHours()).padStart(2, "0"),
    ":", String(startDate.getMinutes()).padStart(2, "0")
  ].join("");

  // 3. 找到 birdreport.cn 标签页
  const allTabs = await chrome.tabs.query({ currentWindow: true });
  const brTab = allTabs.find(t => {
    try {
      const url = new URL(t.url);
      return url.origin === "https://www.birdreport.cn" && url.pathname.startsWith("/member/");
    } catch (_) {
      return false;
    }
  });
  if (!brTab) {
    reportStatus("请先打开中国观鸟记录中心的「创建记录」页面。");
    return;
  }

  // 4. 填写时间
  reportStatus("正在填写时间...");
  try {
    const fillResults = await chrome.scripting.executeScript({
      target: { tabId: brTab.id, allFrames: true },
      world: "MAIN",
      func: (st, et) => {
        const $ = window.jQuery;
        if (!$ || !$('input[name="start_time"]').length) return false;
        $('input[name="start_time"]').val(st).trigger("change");
        $('input[name="end_time"]').val(et).trigger("change");
        return true;
      },
      args: [startDateTime, endDateTime],
    });
    if (!fillResults.some(r => r.result === true)) {
      reportStatus("未找到时间输入框，请确认已打开「创建记录」页面。");
      return;
    }
  } catch (e) {
    reportStatus(`填写时间失败：${e.message}`);
    return;
  }

  // 5. 点击"下一步，导入鸟种"
  reportStatus("正在提交并跳转到导入页面...");
  try {
    const clickResults = await chrome.scripting.executeScript({
      target: { tabId: brTab.id, allFrames: true },
      world: "MAIN",
      func: () => {
        const btn = document.getElementById("importTaxon");
        if (btn) { btn.click(); return true; }
        return false;
      },
    });
    if (!clickResults.some(r => r.result === true)) {
      reportStatus("未找到「下一步，导入鸟种」按钮，请检查创建记录页面。");
      return;
    }
  } catch (e) {
    reportStatus(`点击提交失败：${e.message}`);
    return;
  }

  // 6. 等待 import.html 加载（轮询检测上传控件出现）
  reportStatus("等待导入页面加载...");
  let uploadReady = false;
  for (let i = 0; i < 6; i++) {
    await new Promise(r => setTimeout(r, 500));
    try {
      const check = await chrome.scripting.executeScript({
        target: { tabId: brTab.id, allFrames: true },
        func: () => !!document.querySelector('input.layui-upload-file[name="file"]'),
      });
      if (check.some(r => r.result === true)) { uploadReady = true; break; }
    } catch (_) {}
  }
  if (!uploadReady) {
    reportStatus("等待导入页面超时，请检查观鸟记录中心页面。");
    return;
  }

  // 7. 生成 XLS 并上传
  reportStatus("正在上传 XLS...");
  const sheetRows = [["中文名", "数量"], ...exportRows.map(r => [r.chineseName, r.count])];
  const ws = XLSX.utils.aoa_to_sheet(sheetRows);
  const wb = XLSX.utils.book_new();
  XLSX.utils.book_append_sheet(wb, ws, "匹配结果");
  const wbArray = XLSX.write(wb, { bookType: "biff8", type: "array" });
  const bytes = new Uint8Array(wbArray);
  let binary = "";
  for (let i = 0; i < bytes.length; i++) binary += String.fromCharCode(bytes[i]);
  const base64Data = btoa(binary);
  const fileName = buildFileName(cm);

  try {
    const uploadResults = await chrome.scripting.executeScript({
      target: { tabId: brTab.id, allFrames: true },
      func: (data, name) => {
        const input = document.querySelector('input.layui-upload-file[name="file"]');
        if (!input) return false;
        const bin = atob(data);
        const arr = new Uint8Array(bin.length);
        for (let i = 0; i < bin.length; i++) arr[i] = bin.charCodeAt(i);
        const file = new File([arr], name || "data.xls", { type: "application/vnd.ms-excel" });
        const dt = new DataTransfer();
        dt.items.add(file);
        input.files = dt.files;
        input.dispatchEvent(new Event("change", { bubbles: true }));
        return true;
      },
      args: [base64Data, fileName],
    });
    if (uploadResults.some(r => r.result === true)) {
      reportStatus(`已填写时间：${startDateTime} → ${endDateTime}，已选择 XLS 并触发上传，请在记录中心确认导入结果。`);
    } else {
      reportStatus("XLS 上传失败：未找到上传控件。");
    }
  } catch (e) {
    reportStatus(`上传失败：${e.message}`);
  }
}

function downloadRowsAsXls(rows, csvMeta) {
  if (!rows || rows.length === 0) {
    setStatus("没有中文或拉丁名匹配的鸟种记录。");
    return;
  }

  if (typeof XLSX === "undefined" || !XLSX.utils) {
    setStatus("导出失败：SheetJS 未加载，请检查后重试。");
    return;
  }

  const sheetRows = [["中文名", "数量"], ...rows.map((r) => [r.chineseName, r.count])];
  const ws = XLSX.utils.aoa_to_sheet(sheetRows);
  const wb = XLSX.utils.book_new();
  XLSX.utils.book_append_sheet(wb, ws, "匹配结果");

  const wbArray = XLSX.write(wb, { bookType: "biff8", type: "array" });
  const blob = new Blob([wbArray], { type: "application/vnd.ms-excel" });
  const url = URL.createObjectURL(blob);
  const a = document.createElement("a");
  a.href = url;
  const fileName = buildFileName(csvMeta);
  a.download = fileName;
  document.body.appendChild(a);
  a.click();
  a.remove();
  setStatus(`已导出 XLS：${fileName}`);
  setTimeout(() => URL.revokeObjectURL(url), 3000);
}

function normalizeToSubId(input) {
  const s = (input || "").trim();
  if (!s) return null;
  // 支持直接输入 subID，例如 S123456789
  if (/^S\d+$/i.test(s)) return s.toUpperCase();
  // 支持完整 URL，例如 https://ebird.org/checklist/S123456789
  const m = s.match(/\/checklist\/(S\d+)/i);
  if (m) return m[1].toUpperCase();
  return null;
}

async function getActiveTab() {
  const [tab] = await chrome.tabs.query({ active: true, currentWindow: true });
  return tab;
}

function isEbirdChecklistUrl(url) {
  try {
    const parsed = new URL(url);
    return parsed.origin === "https://ebird.org" && /^\/checklist\/S\d+\/?$/.test(parsed.pathname);
  } catch (_) {
    return false;
  }
}

function parseTitleMeta(title) {
  // 示例：
  // 繁中："eBird 记录清单 - 15 三月 2026 - 地点 xxx - 29 种"
  // 英文："eBird checklist - 15 Aug 2026 - loc xxx - 29 species"
  if (!title) {
    return { date: "", location: "", speciesText: "" };
  }
  const parts = title.split(" - ").map((s) => s.trim());
  const date = parts[1] || "";
  const location = parts[2] || "";
  const speciesText = parts[3] || "";
  return { date, location, speciesText };
}

async function loadChecklistTabs() {
  checklistViewVersion++;
  currentDisplayRows = [];
  revisions = new Map();
  excludedFromExport = new Set();
  $("actionRow").style.display = "";
  $("selectSection").style.display = "";
  $("resultSection").style.display = "none";
  $("tableSection").innerHTML = "";
  const noTabHint = $("noTabHint");
  if (noTabHint) {
    noTabHint.textContent = "";
    noTabHint.style.display = "none";
    noTabHint.classList.remove("hint-big");
  }

  const tabs = await chrome.tabs.query({ currentWindow: true });
  const activeTab = await getActiveTab();
  let checklistTabs = tabs
    .filter((t) => isEbirdChecklistUrl(t.url))
    .map((t) => ({
      id: t.id,
      url: t.url,
      title: t.title || t.url
    }));
  if (activeTab?.url && isEbirdChecklistUrl(activeTab.url)) {
    checklistTabs = [
      ...checklistTabs.filter((t) => t.url === activeTab.url),
      ...checklistTabs.filter((t) => t.url !== activeTab.url)
    ];
  }

  const list = $("tabList");
  list.innerHTML = "";

  if (checklistTabs.length === 0) {
    if (noTabHint) {
      noTabHint.textContent =
        "未找到 eBird checklist 标签页。\n请先在当前窗口打开一个 eBird 记录清单页面，再刷新。";
        // "请在eBird checklist 标签页打开本插件。";
      noTabHint.classList.add("hint-big");
      noTabHint.style.display = "";
    }
    selectedChecklistUrl = "";
    return;
  }

  for (const t of checklistTabs) {
    const subID = normalizeToSubId(t.url) || "";
    const meta = parseTitleMeta(t.title);

    const card = document.createElement("div");
    card.className = "tab-card";
    card.dataset.url = t.url;

    const dateEl = document.createElement("div");
    dateEl.className = "tab-date";
    dateEl.textContent = meta.date || "(无日期)";

    const locEl = document.createElement("div");
    locEl.className = "tab-location";
    locEl.textContent = meta.location || "(无地点)";

    const spEl = document.createElement("div");
    spEl.className = "tab-species";
    spEl.textContent = meta.speciesText || `${subID} · ${t.title}`;

    card.appendChild(dateEl);
    card.appendChild(locEl);
    card.appendChild(spEl);

    card.addEventListener("click", () => {
      selectedChecklistUrl = t.url;
      for (const c of list.querySelectorAll(".tab-card")) {
        c.classList.toggle("selected", c.dataset.url === selectedChecklistUrl);
      }
    });

    list.appendChild(card);
  }

  // 默认优先选中当前激活标签页（如果它就是 checklist）
  if (activeTab?.url && isEbirdChecklistUrl(activeTab.url)) {
    selectedChecklistUrl = activeTab.url;
    for (const c of list.querySelectorAll(".tab-card")) {
      c.classList.toggle("selected", c.dataset.url === selectedChecklistUrl);
    }
  } else {
    selectedChecklistUrl = "";
  }
}

async function run() {
  const viewVersion = checklistViewVersion;
  const subID = normalizeToSubId(selectedChecklistUrl);
  if (!subID) {
    setStatus(
      "请选中eBird checklist 卡片后重试。"
    );
    return;
  }

  $("fetchBtn").disabled = true;
  setStatus(`正在下载 eBird 清单 CSV：${subID}\n`);

  try {
    const tabs = await chrome.tabs.query({ currentWindow: true });
    if (viewVersion !== checklistViewVersion) return;
    const usedTab = tabs.find(
      (t) => isEbirdChecklistUrl(t.url) && normalizeToSubId(t.url) === subID
    );
    if (!usedTab) {
      setStatus("所选清单标签页已关闭或已跳转，请刷新列表后重试。");
      return;
    }
    const resp = await chrome.runtime.sendMessage({
      type: "FETCH_EBIRD_CHECKLIST",
      subID,
      tabId: usedTab.id
    });
    if (viewVersion !== checklistViewVersion) return;

    if (!resp?.ok) {
      setStatus(`失败：${resp?.error || "未知错误"}`);
      return;
    }

    setStatus(`完成：共 ${resp.rowCount} 行。`);

    const tabInfo = { url: usedTab.url, title: usedTab.title || usedTab.url };

    renderMainTable(resp.displayRows || [], subID, resp.timings, tabInfo, resp.meta);
  } catch (error) {
    if (viewVersion === checklistViewVersion) setStatus(`转换失败：${error.message || String(error)}`);
  } finally {
    $("fetchBtn").disabled = false;
  }
}

$("fetchBtn").addEventListener("click", run);

function renderMainTable(rows, subID, timings, tabInfo, csvMeta) {
  const container = $("tableSection");
  container.innerHTML = "";
  currentDisplayRows = rows || [];
  revisions = new Map();
  excludedFromExport = new Set();

  if (!rows || rows.length === 0) {
    return;
  }

  const cm = csvMeta || {};
  const dateDisplay = cm.date || "";
  const startTimeDisplay = cm.startTime || "";
  const locationDisplay = cm.location || "";

  function goBack() {
    loadChecklistTabs().catch((e) => {
      setStatus(`刷新标签页失败：${String(e)}`);
    });
  }

  $("actionRow").style.display = "none";
  $("selectSection").style.display = "none";
  const resultHeader = $("resultHeader");
  resultHeader.innerHTML = "";

  const topBackRow = document.createElement("div");
  topBackRow.className = "row";
  const topBackBtn = document.createElement("button");
  topBackBtn.className = "back-btn";
  topBackBtn.textContent = "← 返回列表";
  topBackBtn.type = "button";
  topBackBtn.addEventListener("click", goBack);
  topBackRow.appendChild(topBackBtn);
  topBackRow.style.marginBottom = "6px";
  resultHeader.appendChild(topBackRow);
  const titleMeta = parseTitleMeta(tabInfo?.title || "");
  const card = document.createElement("div");
  card.className = "tab-card selected";
  card.dataset.url = tabInfo?.url || "";
  const dateEl = document.createElement("div");
  dateEl.className = "tab-date";
  dateEl.textContent =
    (dateDisplay || titleMeta.date || "(无日期)") +
    (startTimeDisplay ? " " + startTimeDisplay : "");
  const locEl = document.createElement("div");
  locEl.className = "tab-location";
  locEl.textContent = locationDisplay || titleMeta.location || "(无地点)";
  const spEl = document.createElement("div");
  spEl.className = "tab-species";
  spEl.textContent = titleMeta.speciesText || `${subID} · ${tabInfo?.title || ""}`;
  card.appendChild(dateEl);
  card.appendChild(locEl);
  card.appendChild(spEl);
  resultHeader.appendChild(card);
  $("resultSection").style.display = "";

  const legend = document.createElement("div");
  legend.className = "table-legend";
  legend.style.marginTop = "8px";
  legend.style.marginBottom = "8px";
  legend.style.fontSize = "var(--font-size-base)";
  legend.style.color = "#5f6368";
  const greenSpan = document.createElement("span");
  greenSpan.className = "legend-chip";
  greenSpan.style.background = "#e6f4ea";
  greenSpan.textContent = "完全匹配";
  const yellowSpan = document.createElement("span");
  yellowSpan.className = "legend-chip";
  yellowSpan.style.background = "#fff7d6";
  yellowSpan.textContent = "不完全匹配";
  const redSpan = document.createElement("span");
  redSpan.className = "legend-chip";
  redSpan.style.background = "#fce8e6";
  redSpan.textContent = "无法匹配";
  const blueSpan = document.createElement("span");
  blueSpan.className = "legend-chip";
  blueSpan.style.background = "#e8f0fe";
  blueSpan.textContent = "建议值";
  const appendLegendSep = (el) => {
    const sep = document.createElement("span");
    sep.textContent = "";
    sep.style.display = "inline-block";
    sep.style.width = "6px";
    sep.style.textAlign = "center";
    el.appendChild(sep);
  };
  legend.appendChild(greenSpan);
  appendLegendSep(legend);
  legend.appendChild(yellowSpan);
  appendLegendSep(legend);
  legend.appendChild(redSpan);
  appendLegendSep(legend);
  legend.appendChild(blueSpan);
  container.appendChild(legend);

  const table = document.createElement("table");
  table.className = "main-table";

  const thead = document.createElement("thead");
  thead.innerHTML =
    "<tr><th class='col-count'>数量</th><th class='col-species'>鸟种</th><th class='col-actions'>操作</th></tr>";
  table.appendChild(thead);

  const tbody = document.createElement("tbody");

  function getRowClass(r, idx) {
    const t = Number(r.matchType);
    const isRevised = revisions.has(idx);
    let baseClass;

    if (isRevised) {
      baseClass = "row-blue";
    } else if (t === 1) {
      baseClass = "row-green";
    } else if (t === 5) {
      baseClass = "row-blue";
    } else if (t === 2 || t === 3) {
      baseClass = "row-yellow";
    } else {
      baseClass = "row-red";
    }

    return excludedFromExport.has(idx) ? `${baseClass} row-excluded` : baseClass;
  }

  function getSpeciesDisplay(r, idx) {
    const t = Number(r.matchType);
    const revised = revisions.get(idx);
    const isRevised = Boolean(revised);
    const ebirdCnClean = r.ebirdChineseClean || r.ebirdChineseDisplay || r.ebirdSpeciesRaw || "";
    const ebirdCnDisplay = r.ebirdChineseDisplay || r.ebirdSpeciesRaw || "";
    const ebirdLatin = r.ebirdLatinRaw || r.ebirdLatinTwo || "";
    const ebirdLatinTwo = r.ebirdLatinTwo || r.ebirdLatinRaw || "";
    const cnAlias = t === 1 || t === 2 ? (r.ebirdAliasChinese || "") : "";

    if (isRevised) {
      return {
        cnMain: ebirdCnDisplay,
        cnAlias: "",
        cnSuggestion: revised.zhengCn || "",
        cnMuted: true,
        latinMain: ebirdLatin,
        latinSuggestion: revised.zhengLatin || "",
        latinMuted: true
      };
    }

    if (t === 1) {
      return {
        cnMain: ebirdCnClean,
        cnAlias,
        cnSuggestion: "",
        cnMuted: false,
        latinMain: ebirdLatinTwo,
        latinSuggestion: "",
        latinMuted: false
      };
    }
    if (t === 2) {
      return {
        cnMain: ebirdCnClean,
        cnAlias,
        cnSuggestion: "",
        cnMuted: false,
        latinMain: r.ebirdLatinRaw || "",
        latinSuggestion: r.zhengLatin || "",
        latinMuted: true
      };
    }
    if (t === 3) {
      return {
        cnMain: ebirdCnDisplay,
        cnAlias: "",
        cnSuggestion: r.zhengCn || "",
        cnMuted: true,
        latinMain: ebirdLatin,
        latinSuggestion: "",
        latinMuted: false
      };
    }
    if (t === 5) {
      return {
        cnMain: ebirdCnDisplay,
        cnAlias: "",
        cnSuggestion: r.zhengCn || "",
        cnMuted: true,
        latinMain: ebirdLatin,
        latinSuggestion: r.zhengLatin || "",
        latinMuted: true
      };
    }

    return {
      cnMain: ebirdCnDisplay,
      cnAlias: "",
      cnSuggestion: "",
      cnMuted: false,
      latinMain: ebirdLatin,
      latinSuggestion: "",
      latinMuted: false
    };
  }

  function appendMainAndSuggestion(parent, mainText, suggestionText, muted, isLatin, aliasText = "") {
    const line = document.createElement("div");
    line.className = `species-main${isLatin ? " latin-text" : ""}`;
    const main = document.createElement("span");
    main.className = "species-chunk";
    if (muted) main.classList.add("muted");
    main.textContent = mainText || "";
    if (isLatin) main.classList.add("latin-text");
    if (aliasText) {
      const alias = document.createElement("span");
      alias.className = "muted";
      alias.textContent = ` (${aliasText})`;
      main.appendChild(alias);
    }
    line.appendChild(main);

    if (suggestionText) {
      const suggestionPart = document.createElement("span");
      suggestionPart.className = "species-chunk";
      if (isLatin) suggestionPart.classList.add("latin-text");
      const arrow = document.createElement("span");
      arrow.className = "arrow";
      arrow.textContent = "→ ";
      const txt = document.createElement("span");
      txt.textContent = suggestionText;
      if (isLatin) txt.className = "latin-text";
      suggestionPart.appendChild(arrow);
      suggestionPart.appendChild(txt);
      line.appendChild(suggestionPart);
    }

    parent.appendChild(line);
  }

  function buildRow(idx) {
    const r = rows[idx];
    const tr = document.createElement("tr");
    const t = Number(r.matchType);
    const isRevised = revisions.has(idx);
    tr.className = getRowClass(r, idx);
    tr.dataset.rowIndex = String(idx);

    // 1) 数量列
    const tdCount = document.createElement("td");
    tdCount.className = "nowrap col-count";
    const countDisplay = r.countDisplay ?? "";
    if (countDisplay === "1 (X)") {
      tdCount.appendChild(document.createTextNode("1"));
      const muted = document.createElement("span");
      muted.className = "muted";
      muted.textContent = " (X)";
      tdCount.appendChild(muted);
    } else {
      tdCount.textContent = countDisplay;
    }
    tr.appendChild(tdCount);

    // 2) 鸟种列（中文 + 拉丁名）
    const tdSpecies = document.createElement("td");
    tdSpecies.className = "col-species";
    const speciesCell = document.createElement("div");
    speciesCell.className = "species-cell";
    const display = getSpeciesDisplay(r, idx);

    const cnBlock = document.createElement("div");
    cnBlock.className = "species-cn-block";
    appendMainAndSuggestion(
      cnBlock,
      display.cnMain,
      display.cnSuggestion,
      display.cnMuted,
      false,
      display.cnAlias
    );

    const latinBlock = document.createElement("div");
    latinBlock.className = "species-latin-block";
    appendMainAndSuggestion(
      latinBlock,
      display.latinMain,
      display.latinSuggestion,
      display.latinMuted,
      true
    );

    const inputSlot = document.createElement("div");
    inputSlot.className = "revise-input-slot";

    speciesCell.appendChild(cnBlock);
    speciesCell.appendChild(latinBlock);
    speciesCell.appendChild(inputSlot);
    tdSpecies.appendChild(speciesCell);
    tr.appendChild(tdSpecies);

    // 3) 操作列（修订/撤销 + 移除/恢复）
    const tdActions = document.createElement("td");
    tdActions.className = "col-actions";
    const btnWrap = document.createElement("div");
    btnWrap.className = "actions-btn-wrap";

    if (t !== 1) {
      if (isRevised) {
        const undoBtn = document.createElement("button");
        undoBtn.className = "undo-btn";
        undoBtn.textContent = "撤销";
        undoBtn.type = "button";
        btnWrap.appendChild(undoBtn);
      } else {
        const revBtn = document.createElement("button");
        revBtn.className = "revise-btn";
        revBtn.textContent = "修订";
        revBtn.type = "button";
        btnWrap.appendChild(revBtn);
      }
    }

    const excludeBtn = document.createElement("button");
    excludeBtn.className = "exclude-btn";
    excludeBtn.textContent = excludedFromExport.has(idx) ? "恢复" : "移除";
    excludeBtn.type = "button";
    btnWrap.appendChild(excludeBtn);

    tdActions.appendChild(btnWrap);
    tr.appendChild(tdActions);

    return tr;
  }

  function replaceRow(oldTr, idx) {
    const newTr = buildRow(idx);
    tbody.replaceChild(newTr, oldTr);
    return newTr;
  }

  function showReviseInput(tr, idx) {
    const inputSlot = tr.querySelector(".revise-input-slot");
    if (!inputSlot || inputSlot.querySelector(".revise-input-row")) return;

    const row = document.createElement("div");
    row.className = "revise-input-row";
    const arrow = document.createElement("span");
    arrow.className = "arrow";
    arrow.textContent = "→ ";
    const inputWrap = document.createElement("div");
    inputWrap.className = "revise-input-wrap";
    const input = document.createElement("input");
    input.type = "text";
    input.placeholder = "输入中文名";
    input.className = "revise-input";
    const confirmBtn = document.createElement("button");
    confirmBtn.className = "confirm-revise-btn";
    confirmBtn.textContent = "确认";
    confirmBtn.type = "button";
    confirmBtn.dataset.rowIndex = String(idx);

    inputWrap.appendChild(input);
    inputWrap.appendChild(confirmBtn);
    row.appendChild(arrow);
    row.appendChild(inputWrap);
    inputSlot.appendChild(row);
    input.focus();
  }

  for (let idx = 0; idx < rows.length; idx++) {
    tbody.appendChild(buildRow(idx));
  }

  table.appendChild(tbody);
  container.appendChild(table);

  const speciesCountEl = document.createElement("div");
  speciesCountEl.className = "export-summary";
  container.appendChild(speciesCountEl);

  const durationEl = document.createElement("div");
  durationEl.className = "export-summary";
  const duration = parseDuration(cm.duration || "");
  const durationHours = duration.hours + duration.minutes / 60;
  durationEl.textContent = Number.isFinite(durationHours) && durationHours > 0
    ? `eBird计时时间：${durationHours.toFixed(1)} 小时`
    : "eBird计时时间：未提供或无法解析";
  container.appendChild(durationEl);

  const uploadStatusEl = document.createElement("div");
  uploadStatusEl.className = "status upload-status";
  uploadStatusEl.setAttribute("role", "status");
  const showUploadStatus = (message) => { uploadStatusEl.textContent = message || ""; };

  const fillUploadWrap = document.createElement("div");
  fillUploadWrap.className = "row";
  const fillUploadBtn = document.createElement("button");
  let uploading = false;
  fillUploadBtn.id = "fillAndUploadBtn";
  fillUploadBtn.style.background = "#188038";
  fillUploadBtn.textContent = "填入时间并上传 XLS";
  fillUploadBtn.addEventListener("click", () => {
    if (uploading) return;
    uploading = true;
    setStatus("");
    updateExportBtn();
    fillTimeAndUpload(cm, showUploadStatus)
      .catch((error) => showUploadStatus(`上传失败：${error.message || String(error)}`))
      .finally(() => { uploading = false; updateExportBtn(); });
  });
  fillUploadWrap.appendChild(fillUploadBtn);
  container.appendChild(fillUploadWrap);

  const btnWrap = document.createElement("div");
  btnWrap.className = "row";
  const exportBtn = document.createElement("button");
  exportBtn.id = "exportXlsBtn";
  exportBtn.style.background = "#1a73e8";
  exportBtn.textContent = "导出为 XLS";
  exportBtn.addEventListener("click", () => {
    const exportRows = buildExportRows(currentDisplayRows, revisions, excludedFromExport);
    downloadRowsAsXls(exportRows, cm);
  });
  btnWrap.appendChild(exportBtn);
  container.appendChild(btnWrap);
  container.appendChild(uploadStatusEl);

  function updateExportBtn() {
    const n = buildExportRows(currentDisplayRows, revisions, excludedFromExport).length;
    speciesCountEl.textContent = `可导出鸟种数：${n}`;
    exportBtn.disabled = n === 0;
    fillUploadBtn.disabled = uploading || n === 0;
  }
  updateExportBtn();

  tbody.addEventListener("click", async (e) => {
    const btn = e.target.closest("button");
    if (!btn) return;
    const tr = btn.closest("tr");
    if (!tr) return;
    const idx = parseInt(tr.dataset.rowIndex, 10);

    const excludeBtn = e.target.closest(".exclude-btn");
    if (excludeBtn) {
      if (excludedFromExport.has(idx)) {
        excludedFromExport.delete(idx);
      } else {
        excludedFromExport.add(idx);
      }
      replaceRow(tr, idx);
      updateExportBtn();
      return;
    }
    if (btn.classList.contains("undo-btn")) {
      revisions.delete(idx);
      replaceRow(tr, idx);
      updateExportBtn();
      return;
    }

    if (btn.classList.contains("revise-btn")) {
      showReviseInput(tr, idx);
      return;
    }

    if (btn.classList.contains("confirm-revise-btn")) {
      const inputSlot = tr.querySelector(".revise-input-slot");
      const input = inputSlot?.querySelector(".revise-input");
      const val = (input?.value || "").trim();
      if (!val) {
        if (inputSlot) inputSlot.innerHTML = "";
        return;
      }
      const hintEl = inputSlot?.querySelector(".revise-hint");
      if (hintEl) hintEl.remove();
      btn.disabled = true;
      try {
        const resp = await chrome.runtime.sendMessage({ type: "LOOKUP_ZHENG_BY_CN", cn: val });
        if (currentDisplayRows !== rows || tr.parentNode !== tbody) return;
        if (!resp?.ok || !resp.found) {
          if (inputSlot) {
            const hint = document.createElement("div");
            hint.className = "revise-hint";
            hint.textContent = "未匹配到郑4.0中文名";
            inputSlot.appendChild(hint);
          }
          return;
        }
        revisions.set(idx, { zhengCn: resp.cn, zhengLatin: resp.latin });
        replaceRow(tr, idx);
        updateExportBtn();
      } catch (err) {
        if (inputSlot) {
          const hint = document.createElement("div");
          hint.className = "revise-hint";
          hint.textContent = "查询失败，请重试";
          inputSlot.appendChild(hint);
        }
      } finally {
        btn.disabled = false;
      }
    }
  });

  if (timings) {
    const d = timings.downloadMs;
    const p = timings.processMs;
    const t = timings.totalMs;
    const timingEl = document.createElement("div");
    timingEl.className = "timing";
    timingEl.textContent = `下载 ${Math.round(d)} ms · 解析/匹配 ${Math.round(p)} ms · 总计 ${Math.round(t)} ms`;
    container.appendChild(timingEl);
  }

  const bottomBackRow = document.createElement("div");
  bottomBackRow.className = "row";
  const bottomBackBtn = document.createElement("button");
  bottomBackBtn.className = "back-btn";
  bottomBackBtn.textContent = "← 返回列表";
  bottomBackBtn.type = "button";
  bottomBackBtn.addEventListener("click", goBack);
  bottomBackRow.appendChild(bottomBackBtn);
  bottomBackRow.style.marginBottom = "18px";
  container.appendChild(bottomBackRow);
}


$("refreshBtn").addEventListener("click", () => {
  loadChecklistTabs().catch((e) => {
    setStatus(`刷新标签页失败：${String(e)}`);
  });
});

$("openEbird").addEventListener("click", () => {
  chrome.tabs.create({ url: "https://ebird.org/mychecklists" });
});
$("openBirdreport").addEventListener("click", () => {
  chrome.tabs.create({ url: "https://www.birdreport.cn/member/index.html?action=news" });
});

// 弹窗打开时自动加载
loadChecklistTabs().catch((e) => {
  setStatus(`扫描标签页失败：${String(e)}`);
});
