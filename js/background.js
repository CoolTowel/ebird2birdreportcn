function parseCsv(text) {
  // 按完整记录解析；备注中的引号内换行不能被当作新鸟种。
  const input = String(text).replace(/^\uFEFF/, "").replace(/\r\n?/g, "\n");
  const records = [];
  let row = [];
  let cur = "";
  let inQuotes = false;
  const finishRow = () => {
    row.push(cur);
    if (row.some((cell) => cell.trim() !== "")) records.push(row);
    row = [];
    cur = "";
  };

  for (let i = 0; i < input.length; i++) {
    const ch = input[i];

    if (inQuotes) {
      if (ch === '"') {
        const next = input[i + 1];
        if (next === '"') {
          cur += '"';
          i++;
        } else {
          inQuotes = false;
        }
      } else {
        cur += ch;
      }
    } else {
      if (ch === ",") {
        row.push(cur);
        cur = "";
      } else if (ch === "\n") {
        finishRow();
      } else if (ch === '"' && cur.trim() === "") {
        cur = "";
        inQuotes = true;
      } else {
        cur += ch;
      }
    }
  }
  if (inQuotes) throw new Error("CSV 格式错误：引号未闭合，文件可能下载不完整。");
  finishRow();
  return { header: records[0] || [], rows: records.slice(1) };
}

function pickIndex(header, nameOrNames) {
  const names = Array.isArray(nameOrNames) ? nameOrNames : [nameOrNames];
  const normalized = header.map((name) => normalizeEbirdText(name).toLowerCase());
  for (const n of names) {
    const idx = normalized.indexOf(normalizeEbirdText(n).toLowerCase());
    if (idx !== -1) return idx;
  }
  return -1;
}

function normalizeEbirdText(text) {
  return String(text ?? "")
    .trim()
    .replace(/[\u00a0\u202f]/g, " ")
    .replace(/\s+/g, " ");
}

const EN_MONTHS = {
  jan: "01",
  january: "01",
  feb: "02",
  february: "02",
  mar: "03",
  march: "03",
  apr: "04",
  april: "04",
  may: "05",
  jun: "06",
  june: "06",
  jul: "07",
  july: "07",
  aug: "08",
  august: "08",
  sep: "09",
  sept: "09",
  september: "09",
  oct: "10",
  october: "10",
  nov: "11",
  november: "11",
  dec: "12",
  december: "12"
};

function formatEbirdDate(rawDate) {
  const s = normalizeEbirdText(rawDate);
  if (!s) return "";

  let m = s.match(/^(\d{4})\s*年\s*(\d{1,2})\s*月\s*(\d{1,2})\s*日$/);
  if (!m) m = s.match(/^(\d{4})[/-](\d{1,2})[/-](\d{1,2})$/);
  if (m) {
    return `${m[1]}年${String(m[2]).padStart(2, "0")}月${String(m[3]).padStart(2, "0")}日`;
  }

  m = s.match(/^([A-Za-z]+)\.?\s+(\d{1,2}),?\s+(\d{4})$/);
  if (m) {
    const month = EN_MONTHS[m[1].toLowerCase()];
    if (month) return `${m[3]}年${month}月${String(m[2]).padStart(2, "0")}日`;
  }

  m = s.match(/^(\d{1,2})\s+([A-Za-z]+)\.?,?\s+(\d{4})$/);
  if (m) {
    const month = EN_MONTHS[m[2].toLowerCase()];
    if (month) return `${m[3]}年${month}月${String(m[1]).padStart(2, "0")}日`;
  }

  return s;
}

function formatEbirdStartTime(rawTime) {
  const s = normalizeEbirdText(rawTime).replace(/：/g, ":");
  if (!s) return "";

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

  if (h == null) return s;
  if (is12Hour) {
    if (isPM && h !== 12) h += 12;
    if (!isPM && h === 12) h = 0;
  }
  return `${String(h).padStart(2, "0")}:${mi}`;
}

function buildDownloadUrl(subID) {
  const u = new URL("https://ebird.org/checklist/download");
  u.searchParams.set("subID", subID);
  return u.toString();
}

async function downloadChecklistFromTab(tabId, subID) {
  if (!Number.isInteger(tabId) || tabId < 0) {
    throw new Error("未指定清单标签页，请刷新列表后重新选择。");
  }
  let tab;
  try {
    tab = await chrome.tabs.get(tabId);
  } catch (_) {
    throw new Error("清单标签页已关闭，请重新打开清单并刷新列表。");
  }
  const tabUrl = new URL(tab.url || "about:blank");
  if (tabUrl.origin !== "https://ebird.org" ||
      tabUrl.pathname.replace(/\/$/, "") !== `/checklist/${subID}`) {
    throw new Error("标签页已离开所选清单，请刷新列表后重试。");
  }

  // 网站允许用户清单页下载，但可能向扩展后台返回验证页。
  // 在所选清单页的主环境中发起同源请求，解析与匹配仍留在后台。
  let results;
  try {
    results = await chrome.scripting.executeScript({
      target: { tabId, frameIds: [0] },
      world: "MAIN",
      func: async (expectedSubID, downloadUrl) => {
        // 注入前后页面可能发生导航，因此在请求前再次确认清单。
        if (location.origin !== "https://ebird.org" ||
            location.pathname.replace(/\/$/, "") !== `/checklist/${expectedSubID}`) {
          return { error: "标签页已离开所选清单，请刷新列表后重试。" };
        }
        const controller = new AbortController();
        const timer = setTimeout(() => controller.abort(), 20000);
        try {
          const response = await fetch(downloadUrl, {
            credentials: "include",
            signal: controller.signal
          });
          return {
            ok: response.ok,
            status: response.status,
            contentType: response.headers.get("content-type") || "",
            text: await response.text()
          };
        } catch (error) {
          return { error: error.name === "AbortError"
            ? "下载超时，请确认清单页面已加载完成后重试。"
            : `网络请求失败：${error.message || String(error)}` };
        } finally {
          clearTimeout(timer);
        }
      },
      args: [subID, buildDownloadUrl(subID)]
    });
  } catch (_) {
    throw new Error("无法在所选清单页执行下载，请确认页面已加载、扩展有该网站访问权限，然后重试。");
  }
  const result = results.find((item) => item.frameId === 0)?.result;
  if (result?.error) throw new Error(result.error);
  if (!result || typeof result.text !== "string" || typeof result.status !== "number") {
    throw new Error("清单页未返回下载结果，可能已刷新或关闭，请重试。");
  }
  return result;
}

if (chrome.sidePanel?.setPanelBehavior) {
  chrome.sidePanel
    .setPanelBehavior({ openPanelOnActionClick: true })
    .catch(() => {});
}

function normalizeLatinTwoWords(text) {
  if (!text) return "";
  // 去掉类似 [striolata Group] 这种后缀
  const noBracket = text.split("[").shift().trim();
  const parts = noBracket.split(/\s+/).filter(Boolean);
  if (parts.length === 0) return "";
  if (parts.length === 1) return parts[0];
  return `${parts[0]} ${parts[1]}`;
}

function speciesParenGroups(rawSpecies) {
  const groups = [];
  let depth = 0;
  let start = -1;
  for (let i = 0; i < rawSpecies.length; i++) {
    if (rawSpecies[i] === "(") {
      if (depth === 0) start = i;
      depth++;
    } else if (rawSpecies[i] === ")" && depth > 0) {
      depth--;
      if (depth === 0) groups.push({ start, end: i + 1, text: rawSpecies.slice(start + 1, i).trim() });
    }
  }
  return groups;
}

function latinParenGroup(rawSpecies) {
  const last = speciesParenGroups(rawSpecies || "").at(-1);
  // 中文别名括号不是拉丁名；外层拉丁名可包含 (Domestic type) 等内层说明。
  return last && /^[A-Z][a-z]+\s+[a-z]/.test(last.text) ? last : null;
}

function extractLatinFromEbirdName(rawSpecies) {
  return normalizeLatinTwoWords(extractLatinRawFromEbirdName(rawSpecies));
}

function extractLatinRawFromEbirdName(rawSpecies) {
  return latinParenGroup(rawSpecies)?.text || "";
}

function cleanChineseName(rawSpecies) {
  if (!rawSpecies) return "";
  let name = rawSpecies;
  for (const group of speciesParenGroups(rawSpecies).reverse()) {
    name = name.slice(0, group.start) + name.slice(group.end);
  }
  return name.trim();
}

function extractAliasChinese(rawSpecies) {
  if (!rawSpecies) return "";
  return speciesParenGroups(rawSpecies).find((group) => /[\u4e00-\u9fff]/.test(group.text))?.text || "";
}

function stripLastParenGroup(rawSpecies) {
  // “除去最后那个拉丁名括号”的前面所有部分：保留最后一个括号之前的字符串
  // 例：'纹胸鹛 (纹胸巨鹛) (Mixornis gularis)' -> '纹胸鹛 (纹胸巨鹛)'
  if (!rawSpecies) return "";
  const group = latinParenGroup(rawSpecies);
  return group ? rawSpecies.slice(0, group.start).trim() : rawSpecies.trim();
}

let zhengCache = null;

async function loadZhengTable() {
  if (zhengCache) return zhengCache;
  const url = chrome.runtime.getURL("data/zheng4.csv");
  const res = await fetch(url);
  if (!res.ok) throw new Error(`无法加载郑四鸟名表（HTTP ${res.status}）。`);
  const text = await res.text();
  const { rows } = parseCsv(text);

  const map = new Map();
  const latinTwoMap = new Map();
  for (const r of rows) {
    if (!r || r.length < 2) continue;
    const cn = (r[0] || "").trim();
    const latin = (r[1] || "").trim();
    if (!cn || !latin) continue;
    const latinTwo = normalizeLatinTwoWords(latin);
    map.set(cn, {
      latin,
      latinTwo
    });
    // latinTwo -> cn（若重复，保留第一个）
    if (latinTwo && !latinTwoMap.has(latinTwo)) {
      latinTwoMap.set(latinTwo, { cn, latin, latinTwo });
    }
  }

  zhengCache = { map, latinTwoMap };
  return zhengCache;
}

let exceptionCache = null;

async function loadExceptionTable() {
  if (exceptionCache) return exceptionCache;
  const zheng = await loadZhengTable();
  const url = chrome.runtime.getURL("data/exception.csv");
  const res = await fetch(url);
  if (!res.ok) throw new Error(`无法加载例外表（HTTP ${res.status}）。`);
  const text = await res.text();
  const { rows } = parseCsv(text);
  const map = new Map();
  for (const r of rows) {
    if (!r || r.length < 3) continue;
    const ebirdLatin = (r[1] || "").trim();
    const zhengLatin = (r[2] || "").trim();
    if (!ebirdLatin || !zhengLatin) continue;
    const key = normalizeLatinTwoWords(ebirdLatin);
    const zByLatin = zheng.latinTwoMap.get(normalizeLatinTwoWords(zhengLatin));
    const zhengCn = zByLatin ? zByLatin.cn : "";
    if (!zhengCn) throw new Error(`例外表目标不在郑四鸟名表中：${zhengLatin}`);
    map.set(key, { zhengCn, zhengLatin });
  }
  exceptionCache = map;
  return exceptionCache;
}

chrome.runtime.onMessage.addListener((msg, _sender, sendResponse) => {
  if (!["LOOKUP_ZHENG_BY_CN", "FETCH_EBIRD_CHECKLIST"].includes(msg?.type)) return false;
  (async () => {
    if (msg?.type === "LOOKUP_ZHENG_BY_CN") {
      const cn = String(msg.cn ?? "").trim();
      if (!cn) {
        sendResponse({ ok: false, found: false });
        return;
      }
      const zheng = await loadZhengTable();
      const entry = zheng.map.get(cn);
      if (entry) {
        sendResponse({ ok: true, found: true, cn, latin: entry.latin });
      } else {
        sendResponse({ ok: true, found: false });
      }
      return;
    }
    if (msg?.type !== "FETCH_EBIRD_CHECKLIST") return;
    const tAll0 = performance.now();
    const subID = String(msg.subID || "").toUpperCase();
    if (!/^S\d+$/.test(subID)) {
      sendResponse({ ok: false, error: "subID 格式不正确（应类似 S123456789）" });
      return;
    }

    const tFetch0 = performance.now();
    const res = await downloadChecklistFromTab(msg.tabId, subID);
    const downloadMs = performance.now() - tFetch0;

    if (!res.ok) {
      sendResponse({ ok: false, error: `eBird 下载失败（HTTP ${res.status}）。请确认已登录 eBird、拥有清单访问权限，稍后重试。` });
      return;
    }
    const text = res.text;

    // 登录页、限流页和错误页可能使用任意语言，并返回 HTTP 200。
    if (/\b(?:text\/html|application\/xhtml\+xml)\b/i.test(res.contentType) ||
        /^\s*(?:<!doctype\s+html|<html\b|<head\b|<body\b)/i.test(text)) {
      sendResponse({
        ok: false,
        error: /anubis|captcha|正在确认你是不是机器人/i.test(text)
          ? "eBird 清单页仍需完成机器人验证。请打开所选清单，在网站中完成验证，确认可手动下载 CSV 后再转换。"
          : "eBird 返回了网页而不是 CSV，可能是登录、权限或网站错误页面。请先在同一浏览器中登录 eBird，确认该清单可手动下载，然后重试。"
      });
      return;
    }

    const tProc0 = performance.now();
    const { header, rows } = parseCsv(text);

    // 兼容繁体/简体/英文表头
    const idxSpecies = pickIndex(header, ["鳥種", "鸟种", "Species"]);
    const idxCount = pickIndex(header, ["數量", "数量", "Count"]);
    const idxDate = pickIndex(header, ["賞鳥日期", "观察日期", "Observation Date"]);
    const idxStart = pickIndex(header, ["開始時間", "开始时间", "Start Time"]);
    const idxDur = pickIndex(header, ["持續時間", "观鸟时长", "Duration"]);
    const idxLocation = pickIndex(header, ["地點", "地点", "Location"]);

    if (idxSpecies === -1 || idxCount === -1) {
      const missing = [idxSpecies === -1 ? "鸟种（鳥種 / Species）" : "", idxCount === -1 ? "数量（數量 / Count）" : ""].filter(Boolean);
      sendResponse({
        ok: false,
        error: `CSV 缺少表头：${missing.join("、")}。实际读取的表头：${header.length ? JSON.stringify(header.slice(0, 20).map((name) => name.slice(0, 80))) : "（空文件）"}。请确认下载的是 eBird 清单 CSV（支持简体、繁体和英文）。`
      });
      return;
    }

    const invalidRow = rows.findIndex((row) => row.length !== header.length);
    if (invalidRow !== -1) throw new Error(`CSV 第 ${invalidRow + 1} 条数据的列数与表头不一致，请重新下载。`);

    let sharedDate = "";
    let sharedStart = "";
    let sharedDur = "";
    let sharedLocation = "";
    if (rows.length > 0) {
      const first = rows[0];
      sharedDate = idxDate >= 0 ? first[idxDate] ?? "" : "";
      sharedStart = idxStart >= 0 ? first[idxStart] ?? "" : "";
      sharedDur = idxDur >= 0 ? first[idxDur] ?? "" : "";
      sharedLocation = idxLocation >= 0 ? first[idxLocation] ?? "" : "";
    }

    // 日期格式化为 yyyy年MM月dd日；开始时间格式化为 24 小时制 HH:mm
    const formattedDate = formatEbirdDate(sharedDate);
    const formattedStart = formatEbirdStartTime(sharedStart);

    const zheng = await loadZhengTable();
    const exception = await loadExceptionTable();

    const displayRows = [];

    for (const r of rows) {
      if (!r || r.length <= 1) continue;
      const rawSpecies = r[idxSpecies] ?? "";
      const rawCount = r[idxCount] ?? "";

      const cleanCn = cleanChineseName(rawSpecies); // 括号外中文名
      const aliasCn = extractAliasChinese(rawSpecies); // 第一个中文括号（若有）

      const latinTwo = extractLatinFromEbirdName(rawSpecies); // 拉丁名前两个词（用于匹配）
      const latinRaw = extractLatinRawFromEbirdName(rawSpecies); // eBird 原始拉丁括号内容（用于显示）
      const ebirdCnDisplay = stripLastParenGroup(rawSpecies); // 去掉最后拉丁括号后的中文部分（用于显示）

      // 新流程：先按拉丁名匹配，若拉丁无结果，再按中文名匹配
      const zByLatin = latinTwo ? zheng.latinTwoMap.get(latinTwo) : null;
      const zByCn = !zByLatin && cleanCn ? zheng.map.get(cleanCn) : null;

      // 数量展示：X -> 1 (X)
      let countDisplay = (rawCount ?? "").toString().trim();
      if (countDisplay.toUpperCase() === "X") {
        countDisplay = "1 (X)";
      }

      // 四种情况（在“先拉丁后中文”的匹配流程下重新定义）：
      // 1) 先按拉丁匹配到，且 cleanCn 与 zheng.cn 一致      => 绿（完全一致）
      // 2) 拉丁无匹配，但中文匹配到                         => 黄（中文对，但 eBird 中的拉丁不同/缺失）
      // 3) 拉丁匹配到，但中文与 zheng.cn 不同/缺失           => 黄（拉丁对，但中文需要按 zheng4 更正）
      // 4) 拉丁和中文都没有匹配到                           => 红
      let matchType = 4;
      let zhengCn = "";
      let zhengLatin = "";
      let zhengLatinTwo = "";

      if (zByLatin) {
        // 先拉丁
        zhengCn = zByLatin.cn;
        zhengLatin = zByLatin.latin;
        zhengLatinTwo = zByLatin.latinTwo;

        if (cleanCn && cleanCn === zhengCn) {
          // 拉丁和中文都与 zheng4 完全一致
          matchType = 1;
        } else {
          // 拉丁对，但中文需要按 zheng4 更正
          matchType = 3;
        }
      } else if (zByCn) {
        // 只有在拉丁无匹配时才退回用中文匹配
        zhengCn = cleanCn;
        zhengLatin = zByCn.latin;
        zhengLatinTwo = zByCn.latinTwo;
        matchType = 2;
      } else if (latinTwo && exception.has(latinTwo)) {
        // 第5类：拉丁和中文都未匹配 zheng4，但 ebird 拉丁在 exception 中
        const ex = exception.get(latinTwo);
        zhengCn = ex.zhengCn;
        zhengLatin = ex.zhengLatin;
        matchType = 5;
      }

      displayRows.push({
        matchType,
        countRaw: rawCount,
        countDisplay,
        // eBird 原始字段
        ebirdSpeciesRaw: rawSpecies,
        ebirdChineseClean: cleanCn,
        ebirdAliasChinese: aliasCn,
        ebirdChineseDisplay: ebirdCnDisplay,
        ebirdLatinRaw: latinRaw,
        ebirdLatinTwo: latinTwo,
        // zheng4.csv 命中信息（若有）
        zhengCn,
        zhengLatin,
        zhengLatinTwo
      });
    }
    const processMs = performance.now() - tProc0;

    const totalMs = performance.now() - tAll0;
    sendResponse({
      ok: true,
      rowCount: rows.length,
      displayRows,
      meta: {
        date: formattedDate,
        startTime: formattedStart,
        duration: sharedDur,
        location: sharedLocation
      },
      timings: { downloadMs, processMs, totalMs }
    });
  })().catch((error) => {
    sendResponse({ ok: false, error: `处理失败：${error.message || String(error)}` });
  });

  // Keep the message channel open for async response
  return true;
});
