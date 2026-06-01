function parseCsvLine(line) {
  // Minimal RFC4180-ish CSV line parser (handles quotes, commas, escaped quotes)
  const out = [];
  let cur = "";
  let inQuotes = false;

  for (let i = 0; i < line.length; i++) {
    const ch = line[i];

    if (inQuotes) {
      if (ch === '"') {
        const next = line[i + 1];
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
        out.push(cur);
        cur = "";
      } else if (ch === '"') {
        inQuotes = true;
      } else {
        cur += ch;
      }
    }
  }
  out.push(cur);
  return out;
}

function parseCsv(text) {
  // Normalize newlines; ignore empty trailing lines
  const lines = text.replace(/\r\n/g, "\n").replace(/\r/g, "\n").split("\n");
  const nonEmpty = lines.filter((l) => l !== "");
  if (nonEmpty.length === 0) return { header: [], rows: [] };

  const header = parseCsvLine(nonEmpty[0]);
  const rows = [];
  for (let i = 1; i < nonEmpty.length; i++) {
    rows.push(parseCsvLine(nonEmpty[i]));
  }
  return { header, rows };
}

function pickIndex(header, nameOrNames) {
  const names = Array.isArray(nameOrNames) ? nameOrNames : [nameOrNames];
  for (const n of names) {
    const idx = header.indexOf(n);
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

function extractLatinFromEbirdName(rawSpecies) {
  if (!rawSpecies) return "";
  const matches = [...rawSpecies.matchAll(/\(([^)]+)\)/g)];
  if (matches.length === 0) return "";
  const last = matches[matches.length - 1][1]; // 拿最后一个括号里的内容
  return normalizeLatinTwoWords(last);
}

function extractLatinRawFromEbirdName(rawSpecies) {
  // 取最后一个括号里的原始内容（不做 normalizeLatinTwoWords）
  if (!rawSpecies) return "";
  const matches = [...rawSpecies.matchAll(/\(([^)]+)\)/g)];
  if (matches.length === 0) return "";
  return (matches[matches.length - 1][1] || "").trim();
}

function cleanChineseName(rawSpecies) {
  if (!rawSpecies) return "";
  // 删除所有括号及其内容，只保留前面的中文名
  return rawSpecies.replace(/\s*\(.*?\)/g, "").trim();
}

function extractAliasChinese(rawSpecies) {
  if (!rawSpecies) return "";
  const m = rawSpecies.match(/\(([^()]*[\u4e00-\u9fff][^()]*)\)/);
  // 找到第一个括号里出现中文的内容，作为别名
  return m ? m[1].trim() : "";
}

function stripLastParenGroup(rawSpecies) {
  // “除去最后那个拉丁名括号”的前面所有部分：保留最后一个括号之前的字符串
  // 例：'纹胸鹛 (纹胸巨鹛) (Mixornis gularis)' -> '纹胸鹛 (纹胸巨鹛)'
  if (!rawSpecies) return "";
  const idx = rawSpecies.lastIndexOf("(");
  if (idx === -1) return rawSpecies.trim();
  // 只去掉末尾那段 " (xxx)"，保留前面的别名括号
  return rawSpecies.slice(0, idx).trim();
}

let zhengCache = null;

async function loadZhengTable() {
  if (zhengCache) return zhengCache;
  const url = chrome.runtime.getURL("data/zheng4.csv");
  const res = await fetch(url);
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
    map.set(key, { zhengCn, zhengLatin });
  }
  exceptionCache = map;
  return exceptionCache;
}

chrome.runtime.onMessage.addListener((msg, _sender, sendResponse) => {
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
    const tabId = msg.tabId;
    if (!/^S\d+$/.test(subID)) {
      sendResponse({ ok: false, error: "subID 格式不正确（应类似 S123456789）" });
      return;
    }

    const url = buildDownloadUrl(subID);

    let res;
    try {
      // 如果用户已在浏览器中登录 eBird，这里会带上 cookies（扩展对该域有 host_permissions）
      const tFetch0 = performance.now();
      res = await fetch(url, { credentials: "include" });
      // 只用于测量“等待网络返回”的时间（不含读取 body）
      var fetchMs = performance.now() - tFetch0; // eslint-disable-line no-var
    } catch (e) {
      sendResponse({ ok: false, error: `网络请求失败：${String(e)} 检查是否登录eBird` });
      return;
    }

    const tText0 = performance.now();
    const text = await res.text();
    const downloadMs = performance.now() - tText0 + fetchMs;

    // eBird 未登录/无权限时可能返回登录页 HTML；做一个轻度检测
    if (text.includes("<html") && text.toLowerCase().includes("sign in")) {
      sendResponse({
        ok: false,
        error:
          "看起来拿到的是登录页而不是 CSV。请先在浏览器里登录 eBird（同一浏览器），然后重试。"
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
      sendResponse({
        ok: false,
        error:
          "CSV 表头中找不到“鳥種/数(量)”。请确认是 eBird 导出的观鸟记录 CSV（繁/简体皆可）。"
      });
      return;
    }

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

    const records = [];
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

      const baseRecord = {
        鳥種: rawSpecies,
        數量: rawCount
      };
      records.push(baseRecord);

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
  })();

  // Keep the message channel open for async response
  return true;
});
