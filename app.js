// Google Fonts non-blocking activation (CSP-safe, no inline onload)
const fontLink = document.getElementById("googleFonts");
if (fontLink) fontLink.media = "all";

const map = L.map("map").setView([35.9, 139.7], 8);
L.tileLayer("https://{s}.tile.openstreetmap.org/{z}/{x}/{y}.png", {
  maxZoom: 19,
  attribution: "&copy; OpenStreetMap contributors",
}).addTo(map);

// 現在地ボタン（マップ上）
const LocateControl = L.Control.extend({
  options: { position: "topleft" },
  onAdd() {
    const btn = L.DomUtil.create("div", "leaflet-bar leaflet-control locate-control");
    btn.innerHTML = '<a href="#" title="現在地に移動" role="button" aria-label="現在地に移動">&#x1F4CD;</a>';
    btn.querySelector("a").style.cssText = "display:flex;align-items:center;justify-content:center;width:34px;height:34px;font-size:20px;text-decoration:none;cursor:pointer;background:#fff;";
    L.DomEvent.disableClickPropagation(btn);
    L.DomEvent.on(btn, "click", (e) => {
      L.DomEvent.preventDefault(e);
      if (!navigator.geolocation) { setStatus("この端末では位置情報を利用できません"); return; }
      const a = btn.querySelector("a");
      a.style.opacity = "0.5";
      navigator.geolocation.getCurrentPosition(
        (pos) => {
          a.style.opacity = "1";
          map.setView([pos.coords.latitude, pos.coords.longitude], 13);
        },
        () => { a.style.opacity = "1"; setStatus("位置情報を取得できませんでした"); },
        { enableHighAccuracy: true, timeout: 10000 }
      );
    });
    return btn;
  },
});
map.addControl(new LocateControl());

const markerLayer = L.markerClusterGroup({
  maxClusterRadius: 40,
  spiderfyOnMaxZoom: true,
  disableClusteringAtZoom: 16,
}).addTo(map);
const eventPinIcon = L.divIcon({
  className: "event-pin-wrap",
  html: `<svg class="event-pin" viewBox="0 0 28 40" xmlns="http://www.w3.org/2000/svg" aria-hidden="true">
    <path d="M14 0C6.8 0 1 5.8 1 13c0 9.8 11.4 25.2 12.3 26.3a1 1 0 0 0 1.4 0C15.6 38.2 27 22.8 27 13 27 5.8 21.2 0 14 0z" fill="#e63946" stroke="#ffffff" stroke-width="2"/>
    <circle cx="14" cy="13" r="4.3" fill="#ffffff"/>
  </svg>`,
  iconSize: [28, 40],
  iconAnchor: [14, 39],
  popupAnchor: [0, -34],
});
const MAX_LIST_RENDER = 250;
const MAX_MARKERS = 5000;
let lastFetchedItems = [];
let lastDateText = "";
let lastWarningText = "";

// Metadata from /api/metadata (loaded dynamically)
let REGION_GROUPS = [];
let PREF_CENTERS = {};
let SOURCE_TO_PREF = {};
let VALID_PREFS = new Set();

const selectedPrefs = new Set();
let searchQuery = "";
let searchDebounceTimer = null;
let userLocation = null;
let userLocationMarker = null;
let sortByDistance = false;

const statusEl = document.getElementById("status");
const listEl = document.getElementById("list");
const dateEl = document.getElementById("dateText");
const regionFiltersEl = document.getElementById("regionFilters");
const selectAllBtnEl = document.getElementById("selectAllBtn");
const clearAllBtnEl = document.getElementById("clearAllBtn");

// Event delegation for card clicks and keyboard (single listener)
function handleCardActivation(card) {
  const idx = Number(card.dataset.idx);
  const entry = globalMarkerMap.get(idx);
  if (entry) {
    if (isMobile()) switchTab("map");
    map.setView(entry.marker.getLatLng(), 16);
    entry.marker.openPopup();
  }
}
listEl.addEventListener("click", (ev) => {
  if (ev.target.tagName === "A" || ev.target.closest(".share-btn")) return;
  const card = ev.target.closest(".card");
  if (card) handleCardActivation(card);
});
listEl.addEventListener("keydown", (ev) => {
  if (ev.key !== "Enter" && ev.key !== " ") return;
  const card = ev.target.closest(".card");
  if (card) { ev.preventDefault(); handleCardActivation(card); }
});

function setStatus(text) {
  statusEl.textContent = text;
}

// Event categorization by title keywords
const EVENT_CATEGORIES = [
  { key: "story", label: "おはなし", re: /おはなし|読み聞かせ|絵本|紙芝居|ブックスタート/ },
  { key: "craft", label: "工作", re: /工作|クラフト|ものづくり|手作り|制作/ },
  { key: "music", label: "音楽", re: /リトミック|コンサート|音楽|うた|ミュージック|ピアノ/ },
  { key: "sports", label: "運動", re: /体操|運動|スポーツ|プール|水泳|ヨガ|ダンス|サッカー/ },
  { key: "baby", label: "乳幼児", re: /ベビー|赤ちゃん|乳幼児|0歳|１歳|ねんね|はいはい|よちよち|プレママ|マタニティ|離乳食/ },
  { key: "food", label: "食育", re: /クッキング|料理|食育|おやつ|cooking|ごはん/ },
  { key: "nature", label: "自然", re: /自然|虫|植物|畑|農|星|天体|科学|サイエンス/ },
  { key: "consultation", label: "相談", re: /相談|計測|身体測定|健診|発達/ },
];
function categorizeEvent(title) {
  if (!title) return null;
  for (const cat of EVENT_CATEGORIES) {
    if (cat.re.test(title)) return cat;
  }
  return null;
}

function summarizeBySource(items) {
  const m = new Map();
  for (const e of items) {
    const k = e.source_label || e.source || "unknown";
    m.set(k, (m.get(k) || 0) + 1);
  }
  return Array.from(m.entries())
    .sort((a, b) => b[1] - a[1])
    .map(([k, v]) => `${k}:${v}`)
    .join(", ");
}

function clearMarkers() {
  markerLayer.clearLayers();
}

const fmtDateTime = new Intl.DateTimeFormat("ja-JP", {
  timeZone: "Asia/Tokyo",
  month: "2-digit",
  day: "2-digit",
  hour: "2-digit",
  minute: "2-digit",
});
const fmtDate = new Intl.DateTimeFormat("ja-JP", {
  timeZone: "Asia/Tokyo",
  month: "2-digit",
  day: "2-digit",
});

function formatJst(iso) {
  const d = new Date(iso);
  if (Number.isNaN(d.getTime())) return "不明";
  return fmtDateTime.format(d);
}

function formatJstDate(iso) {
  const d = new Date(iso);
  if (Number.isNaN(d.getTime())) return "";
  return fmtDate.format(d);
}

function formatStartLabel(eventItem) {
  if (eventItem && eventItem.time_unknown) {
    const d = formatJstDate(eventItem.starts_at);
    return d || "";
  }
  return formatJst(eventItem?.starts_at);
}

function formatStartForPopup(eventItem) {
  if (eventItem && eventItem.time_unknown) {
    const d = formatJstDate(eventItem.starts_at);
    return d || "";
  }
  const d = new Date(eventItem?.starts_at);
  if (Number.isNaN(d.getTime())) return "";
  return fmtDateTime.format(d);
}

function parseFiniteCoord(value) {
  if (value === null || value === undefined || value === "") return null;
  const n = Number(value);
  return Number.isFinite(n) ? n : null;
}

function haversineDist(lat1, lng1, lat2, lng2) {
  const R = 6371;
  const toRad = (x) => (x * Math.PI) / 180;
  const dLat = toRad(lat2 - lat1);
  const dLng = toRad(lng2 - lng1);
  const a =
    Math.sin(dLat / 2) ** 2 +
    Math.cos(toRad(lat1)) * Math.cos(toRad(lat2)) * Math.sin(dLng / 2) ** 2;
  return R * 2 * Math.atan2(Math.sqrt(a), Math.sqrt(1 - a));
}

function distanceLabel(km) {
  if (km < 1) return `${Math.round(km * 1000)}m`;
  return `${km.toFixed(1)}km`;
}

function getPrefForEvent(item) {
  const source = String(item.source || "");
  // Try ward_ prefix first, then bare source key
  const key = source.startsWith("ward_") ? source.slice(5) : source;
  if (SOURCE_TO_PREF[key]) return SOURCE_TO_PREF[key];
  // Fallback: try source_label
  const sourceLabel = String(item.source_label || "");
  for (const region of REGION_GROUPS) {
    for (const pref of region.prefs) {
      if (sourceLabel.includes(pref.replace(/[県府都道]$/, ""))) return pref;
    }
  }
  // Fallback: try address
  const address = String(item.address || "");
  for (const region of REGION_GROUPS) {
    for (const pref of region.prefs) {
      if (address.startsWith(pref)) return pref;
    }
  }
  return "";
}

function countByPref(items) {
  const counts = new Map();
  for (const item of items) {
    const pref = getPrefForEvent(item);
    if (!pref) continue;
    counts.set(pref, (counts.get(pref) || 0) + 1);
  }
  return counts;
}

// Region/prefecture checkbox state
const regionGroupCheckboxes = new Map(); // regionId → checkbox
const regionGroupCountSpans = new Map(); // regionId → span
const prefCheckboxes = new Map(); // prefName → checkbox
const prefCountSpans = new Map(); // prefName → span

function initRegionFilters() {
  regionFiltersEl.innerHTML = "";
  for (const region of REGION_GROUPS) {
    const details = document.createElement("details");
    details.className = "region-group";
    // Default open for regions with selected prefs
    const hasSelected = region.prefs.some((p) => selectedPrefs.has(p));
    if (hasSelected) details.open = true;

    const summary = document.createElement("summary");
    summary.className = "region-header";

    const regionCb = document.createElement("input");
    regionCb.type = "checkbox";
    regionCb.addEventListener("click", (ev) => ev.stopPropagation());
    regionCb.addEventListener("change", () => {
      for (const pref of region.prefs) {
        if (regionCb.checked) {
          selectedPrefs.add(pref);
        } else {
          selectedPrefs.delete(pref);
        }
        const pcb = prefCheckboxes.get(pref);
        if (pcb) pcb.checked = regionCb.checked;
      }
      applyFiltersAndRender({ autoFit: false });
    });

    const labelSpan = document.createElement("span");
    labelSpan.textContent = region.label;

    const countSpan = document.createElement("span");
    countSpan.className = "region-count";
    countSpan.textContent = "(0)";

    summary.appendChild(regionCb);
    summary.appendChild(labelSpan);
    summary.appendChild(countSpan);
    details.appendChild(summary);

    regionGroupCheckboxes.set(region.id, regionCb);
    regionGroupCountSpans.set(region.id, countSpan);

    const prefList = document.createElement("div");
    prefList.className = "pref-list";

    for (const pref of region.prefs) {
      const row = document.createElement("label");
      row.className = "pref-option";

      const cb = document.createElement("input");
      cb.type = "checkbox";
      cb.checked = selectedPrefs.has(pref);
      cb.addEventListener("change", () => {
        if (cb.checked) {
          selectedPrefs.add(pref);
        } else {
          selectedPrefs.delete(pref);
        }
        syncRegionCheckbox(region);
        applyFiltersAndRender({ autoFit: false });
      });

      const nameSpan = document.createElement("span");
      nameSpan.textContent = pref;

      const cntSpan = document.createElement("span");
      cntSpan.className = "pref-count";
      cntSpan.textContent = "0";

      row.appendChild(cb);
      row.appendChild(nameSpan);
      row.appendChild(cntSpan);
      prefList.appendChild(row);

      prefCheckboxes.set(pref, cb);
      prefCountSpans.set(pref, cntSpan);
    }

    details.appendChild(prefList);
    regionFiltersEl.appendChild(details);
  }
}

function syncRegionCheckbox(region) {
  const allChecked = region.prefs.every((p) => selectedPrefs.has(p));
  const someChecked = region.prefs.some((p) => selectedPrefs.has(p));
  const rcb = regionGroupCheckboxes.get(region.id);
  if (rcb) {
    rcb.checked = allChecked;
    rcb.indeterminate = !allChecked && someChecked;
  }
}

function updatePrefCounts(prefCounts) {
  for (const region of REGION_GROUPS) {
    let regionTotal = 0;
    for (const pref of region.prefs) {
      const cnt = prefCounts.get(pref) || 0;
      regionTotal += cnt;
      const span = prefCountSpans.get(pref);
      if (span) span.textContent = String(cnt);
      const cb = prefCheckboxes.get(pref);
      if (cb) cb.checked = selectedPrefs.has(pref);
    }
    const rSpan = regionGroupCountSpans.get(region.id);
    if (rSpan) rSpan.textContent = `(${regionTotal})`;
    syncRegionCheckbox(region);
  }
}

function fitMapToSelection() {
  if (selectedPrefs.size === 0) return;
  // If exactly one pref selected, zoom to that pref
  if (selectedPrefs.size === 1) {
    const pref = [...selectedPrefs][0];
    const center = PREF_CENTERS[pref];
    if (center) {
      map.setView([center.lat, center.lng], center.zoom || 10);
      return;
    }
  }
  // If all prefs in one region, zoom to region
  for (const region of REGION_GROUPS) {
    const selectedInRegion = region.prefs.filter((p) => selectedPrefs.has(p));
    if (selectedInRegion.length === selectedPrefs.size && selectedInRegion.length > 0) {
      map.setView([region.center.lat, region.center.lng], region.zoom || 8);
      return;
    }
  }
  // Multiple regions: fit to nationwide
  map.setView([35.9, 139.7], 8);
}

const DAY_NAMES = ["日", "月", "火", "水", "木", "金", "土"];
const DISTANCE_BRACKETS = [1, 3, 5, 10];

function getDayBadge(iso) {
  const d = new Date(iso);
  if (Number.isNaN(d.getTime())) return "";
  const jst = new Date(d.toLocaleString("en-US", { timeZone: "Asia/Tokyo" }));
  const jstDate = new Date(jst.getFullYear(), jst.getMonth(), jst.getDate());
  const today = getJstToday();
  if (jstDate.getTime() === today.getTime()) return "today";
  if (jstDate.getTime() === today.getTime() + 86400000) return "tomorrow";
  return "";
}

function getDateGroupKey(iso) {
  const d = new Date(iso);
  if (Number.isNaN(d.getTime())) return "不明";
  const jst = new Date(d.toLocaleString("en-US", { timeZone: "Asia/Tokyo" }));
  const m = jst.getMonth() + 1;
  const day = jst.getDate();
  const dow = DAY_NAMES[jst.getDay()];
  const today = getJstToday();
  const tomorrow = new Date(today.getTime() + 86400000);
  const jstDate = new Date(jst.getFullYear(), jst.getMonth(), jst.getDate());
  let prefix = "";
  if (jstDate.getTime() === today.getTime()) prefix = "今日 ";
  else if (jstDate.getTime() === tomorrow.getTime()) prefix = "明日 ";
  return `${prefix}${m}/${day} (${dow})`;
}

function getDistanceGroupKey(km) {
  if (km === null) return "位置情報なし";
  for (const bracket of DISTANCE_BRACKETS) {
    if (km < bracket) return `${bracket}km以内`;
  }
  return `${DISTANCE_BRACKETS[DISTANCE_BRACKETS.length - 1]}km以上`;
}

let lastMarkerFingerprint = "";
let globalMarkerMap = new Map();

const mapEmptyStateEl = document.getElementById("mapEmptyState");

function render(items, options = {}) {
  const autoFit = options.autoFit === true;
  const distCache = options.distCache || null;
  const isError = options.isError === true;
  listEl.innerHTML = "";
  if (mapEmptyStateEl) mapEmptyStateEl.style.display = "none";

  if (items.length === 0) {
    clearMarkers();
    globalMarkerMap = new Map();
    lastMarkerFingerprint = "";
    listEl.textContent = "";
    if (!isError) {
      const emptyMsg = document.createElement("p");
      emptyMsg.className = "meta";
      emptyMsg.textContent = "条件に合うイベントは見つかりませんでした。";
      listEl.appendChild(emptyMsg);
      if (mapEmptyStateEl) mapEmptyStateEl.style.display = "";
    }
    return;
  }

  const markerFp = `${items.length}:${items[0]?.id || ""}:${items[items.length - 1]?.id || ""}`;
  const skipMarkers = markerFp === lastMarkerFingerprint;
  const bounds = [];

  if (!skipMarkers) {
    clearMarkers();
    globalMarkerMap = new Map();
    const markers = [];
    const markerLimit = Math.min(items.length, MAX_MARKERS);
    for (let i = 0; i < markerLimit; i += 1) {
      const e = items[i];
      const lat = parseFiniteCoord(e.lat);
      const lng = parseFiniteCoord(e.lng);
      if (lat !== null && lng !== null) {
        const marker = L.marker([lat, lng], { icon: eventPinIcon });
        const popupEl = document.createElement("div");
        popupEl.className = "popup-content";
        const pTitle = document.createElement("div");
        pTitle.className = "popup-title";
        pTitle.textContent = e.title;
        const pTime = document.createElement("div");
        pTime.className = "popup-meta";
        pTime.textContent = formatStartForPopup(e);
        const pVenue = document.createElement("div");
        pVenue.className = "popup-meta";
        pVenue.textContent = e.venue_name || "会場未設定";
        const pActions = document.createElement("div");
        pActions.className = "popup-actions";
        const pLink = document.createElement("a");
        pLink.href = e.url;
        pLink.target = "_blank";
        pLink.rel = "noopener noreferrer";
        pLink.textContent = "詳細ページ";
        pActions.appendChild(pLink);
        if (navigator.share) {
          const pShareBtn = document.createElement("button");
          pShareBtn.type = "button";
          pShareBtn.className = "popup-share-btn";
          pShareBtn.textContent = "共有";
          pShareBtn.addEventListener("click", () => {
            const shareUrl = new URL(location.href);
            shareUrl.searchParams.set("q", e.title.slice(0, 30));
            navigator.share({
              title: e.title,
              text: `${e.title}\n${formatStartForPopup(e)} ${e.venue_name || ""}\n`,
              url: shareUrl.toString(),
            }).catch(() => {});
          });
          pActions.appendChild(pShareBtn);
        }
        popupEl.appendChild(pTitle);
        popupEl.appendChild(pTime);
        popupEl.appendChild(pVenue);
        popupEl.appendChild(pActions);
        marker.bindPopup(popupEl, { maxWidth: 280, minWidth: 200, autoPanPaddingBottomRight: L.point(10, isMobile() ? 70 : 10) });
        marker._eventIdx = i;
        bounds.push([lat, lng]);
        globalMarkerMap.set(i, { marker, lat, lng });
        markers.push(marker);
      }
    }
    markerLayer.addLayers(markers);
    lastMarkerFingerprint = markerFp;
  }

  const frag = document.createDocumentFragment();
  const listLimit = Math.min(items.length, MAX_LIST_RENDER);
  let lastGroupKey = "";
  for (let i = 0; i < listLimit; i += 1) {
    const e = items[i];

    // グループヘッダー挿入
    let groupKey = "";
    if (sortByDistance && userLocation) {
      let km = null;
      if (distCache) {
        const dist = distCache.get(e);
        km = dist !== Infinity ? dist : null;
      } else {
        const eLat = parseFiniteCoord(e.lat);
        const eLng = parseFiniteCoord(e.lng);
        km = eLat !== null && eLng !== null ? haversineDist(userLocation.lat, userLocation.lng, eLat, eLng) : null;
      }
      groupKey = getDistanceGroupKey(km);
    } else {
      groupKey = getDateGroupKey(e.starts_at);
    }
    if (groupKey !== lastGroupKey) {
      const header = document.createElement("div");
      header.className = "group-header";
      header.textContent = groupKey;
      frag.appendChild(header);
      lastGroupKey = groupKey;
    }

    const card = document.createElement("article");
    card.className = "card";
    card.setAttribute("role", "button");
    card.setAttribute("tabindex", "0");
    card.style.setProperty("--i", String(i));
    let distText = "";
    if (userLocation) {
      let km = null;
      if (distCache && distCache.has(e)) {
        const dist = distCache.get(e);
        if (dist !== Infinity) km = dist;
      } else {
        const eLat = parseFiniteCoord(e.lat);
        const eLng = parseFiniteCoord(e.lng);
        if (eLat !== null && eLng !== null) km = haversineDist(userLocation.lat, userLocation.lng, eLat, eLng);
      }
      if (km !== null) distText = `距離: ${distanceLabel(km)}`;
    }
    const badge = getDayBadge(e.starts_at);
    const hasCoord = parseFiniteCoord(e.lat) !== null && parseFiniteCoord(e.lng) !== null;
    const h3 = document.createElement("h3");
    if (badge === "today" || badge === "tomorrow") {
      const badgeSpan = document.createElement("span");
      badgeSpan.className = `day-badge ${badge}`;
      badgeSpan.textContent = badge === "today" ? "今日" : "明日";
      h3.appendChild(badgeSpan);
    }
    h3.appendChild(document.createTextNode(e.title));
    const cat = categorizeEvent(e.title);
    if (cat) {
      const catSpan = document.createElement("span");
      catSpan.className = `category-tag cat-${cat.key}`;
      catSpan.textContent = cat.label;
      h3.appendChild(document.createTextNode(" "));
      h3.appendChild(catSpan);
    }
    card.appendChild(h3);
    const metaStart = document.createElement("div");
    metaStart.className = "meta";
    metaStart.textContent = `開始: ${formatStartLabel(e)}`;
    card.appendChild(metaStart);
    const metaPlace = document.createElement("div");
    metaPlace.className = "meta";
    metaPlace.textContent = `場所: ${e.venue_name || "会場未設定"} ${e.address || ""}`;
    if (!hasCoord) {
      const noMapSpan = document.createElement("span");
      noMapSpan.className = "no-map-tag";
      noMapSpan.textContent = "地図なし";
      metaPlace.appendChild(document.createTextNode(" "));
      metaPlace.appendChild(noMapSpan);
    }
    card.appendChild(metaPlace);
    if (distText) {
      const metaDist = document.createElement("div");
      metaDist.className = "meta";
      metaDist.textContent = distText;
      card.appendChild(metaDist);
    }
    const metaSrc = document.createElement("div");
    metaSrc.className = "meta";
    metaSrc.textContent = `ソース: ${e.source_label || e.source || "unknown"}`;
    card.appendChild(metaSrc);
    const cardActions = document.createElement("div");
    cardActions.className = "card-actions";
    const cardLink = document.createElement("a");
    cardLink.href = e.url;
    cardLink.target = "_blank";
    cardLink.rel = "noopener noreferrer";
    cardLink.textContent = "詳細ページ";
    cardActions.appendChild(cardLink);
    if (navigator.share) {
      const shareBtnEl = document.createElement("button");
      shareBtnEl.type = "button";
      shareBtnEl.className = "share-btn";
      shareBtnEl.textContent = "共有";
      shareBtnEl.addEventListener("click", (ev) => {
        ev.stopPropagation();
        const shareUrl = new URL(location.href);
        shareUrl.searchParams.set("q", e.title.slice(0, 30));
        navigator.share({
          title: e.title,
          text: `${e.title}\n${formatStartLabel(e)} ${e.venue_name || ""}\n`,
          url: shareUrl.toString(),
        }).catch(() => {});
      });
      cardActions.appendChild(shareBtnEl);
    }
    card.appendChild(cardActions);
    card.dataset.idx = String(i);
    card.style.cursor = "pointer";
    frag.appendChild(card);
  }
  if (items.length > listLimit) {
    const more = document.createElement("p");
    more.className = "meta";
    more.textContent = `一覧は先頭 ${listLimit} 件まで表示中（全 ${items.length} 件）`;
    frag.appendChild(more);
  }
  listEl.appendChild(frag);

  if (autoFit && bounds.length > 0) {
    map.fitBounds(bounds, { padding: [30, 30] });
  }

  map.off("popupopen.cardlink");
  map.on("popupopen.cardlink", (ev) => {
    const marker = ev.popup._source;
    if (marker && marker._eventIdx != null) {
      const card = listEl.querySelector(`[data-idx="${marker._eventIdx}"]`);
      if (card) {
        listEl.querySelectorAll(".card.highlight").forEach((c) => c.classList.remove("highlight"));
        card.classList.add("highlight");
        const sideEl = listEl.closest(".side");
        if (sideEl) {
          const cardTop = card.offsetTop - sideEl.offsetTop;
          sideEl.scrollTo({ top: cardTop - sideEl.clientHeight / 3, behavior: "smooth" });
        }
      }
    }
  });
}

function getJstToday() {
  const now = new Date();
  const jstNow = new Date(now.toLocaleString("en-US", { timeZone: "Asia/Tokyo" }));
  return new Date(jstNow.getFullYear(), jstNow.getMonth(), jstNow.getDate());
}

function formatDateValue(d) {
  const y = d.getFullYear();
  const m = String(d.getMonth() + 1).padStart(2, "0");
  const day = String(d.getDate()).padStart(2, "0");
  return `${y}-${m}-${day}`;
}

function parseDateValue(val) {
  if (!val) return null;
  const parts = val.split("-");
  return new Date(Number(parts[0]), Number(parts[1]) - 1, Number(parts[2]));
}

function savePrefsToStorage() {
  try {
    if (selectedPrefs.size > 0) {
      localStorage.setItem("selectedPrefs", JSON.stringify([...selectedPrefs]));
    } else {
      localStorage.removeItem("selectedPrefs");
    }
    localStorage.removeItem("selectedWards");
  } catch (_) {}
}

function restorePrefsFromStorage() {
  try {
    const saved = localStorage.getItem("selectedPrefs");
    if (saved) {
      for (const p of JSON.parse(saved)) {
        if (VALID_PREFS.has(p)) selectedPrefs.add(p);
      }
    }
  } catch (_) {}
}

function syncUrlParams() {
  const params = new URLSearchParams();
  const fromVal = document.getElementById("fromDate").value;
  const untilVal = document.getElementById("untilDate").value;
  const todayStart = getJstToday();
  const defaultFrom = formatDateValue(todayStart);
  const defaultUntil = formatDateValue(new Date(todayStart.getTime() + 30 * 86400000));
  if (fromVal && fromVal !== defaultFrom) params.set("from", fromVal);
  if (untilVal && untilVal !== defaultUntil) params.set("until", untilVal);
  if (selectedPrefs.size > 0) params.set("prefs", Array.from(selectedPrefs).join(","));
  if (searchQuery) params.set("q", searchQuery);
  const qs = params.toString();
  const newUrl = qs ? `${location.pathname}?${qs}` : location.pathname;
  history.replaceState({ tab: currentTab }, "", newUrl);
}

function restoreFromUrl() {
  const params = new URLSearchParams(location.search);
  // Handle manifest shortcuts (e.g. ?preset=today)
  if (params.has("preset")) {
    const range = computePresetRange(params.get("preset"));
    document.getElementById("fromDate").value = formatDateValue(range.from);
    document.getElementById("untilDate").value = formatDateValue(range.until);
  }
  if (params.has("from")) document.getElementById("fromDate").value = params.get("from");
  if (params.has("until")) document.getElementById("untilDate").value = params.get("until");
  if (params.has("prefs")) {
    selectedPrefs.clear();
    for (const p of params.get("prefs").split(",")) {
      if (VALID_PREFS.has(p)) selectedPrefs.add(p);
    }
  }
  if (params.has("q")) {
    searchQuery = params.get("q");
    document.getElementById("searchInput").value = searchQuery;
  }
}

function initDateRange() {
  const fromEl = document.getElementById("fromDate");
  const untilEl = document.getElementById("untilDate");
  const todayStart = getJstToday();
  const minDate = formatDateValue(todayStart);
  const maxDate = formatDateValue(new Date(todayStart.getTime() + 90 * 86400000));
  const defaultUntil = formatDateValue(new Date(todayStart.getTime() + 30 * 86400000));
  fromEl.min = minDate;
  fromEl.max = maxDate;
  untilEl.min = minDate;
  untilEl.max = maxDate;
  if (!fromEl.value) fromEl.value = minDate;
  if (!untilEl.value) untilEl.value = defaultUntil;
}

function applyFiltersAndRender(options = {}) {
  const autoFit = options.autoFit === true;
  const todayStart = getJstToday();

  // 開始日・終了日を取得（逆転時は自動スワップ）
  let fromDate = parseDateValue(document.getElementById("fromDate").value) || todayStart;
  let untilDate = parseDateValue(document.getElementById("untilDate").value);
  if (fromDate && untilDate && fromDate > untilDate) {
    const tmp = fromDate; fromDate = untilDate; untilDate = tmp;
    document.getElementById("fromDate").value = formatDateValue(fromDate);
    document.getElementById("untilDate").value = formatDateValue(untilDate);
  }
  const cutoff = untilDate ? new Date(untilDate.getTime() + 86400000) : new Date(todayStart.getTime() + 30 * 86400000);

  let items = lastFetchedItems.filter((e) => {
    const d = new Date(e.starts_at);
    return !Number.isNaN(d.getTime()) && d >= fromDate && d < cutoff;
  });
  const totalInRange = items.length;

  // 都道府県カウントは日数フィルタ済みデータで計算
  updatePrefCounts(countByPref(items));

  // 都道府県フィルタ
  if (selectedPrefs.size > 0) {
    items = items.filter((e) => {
      const pref = getPrefForEvent(e);
      return selectedPrefs.has(pref);
    });
  }

  // テキスト検索
  if (searchQuery) {
    const q = searchQuery.toLowerCase();
    items = items.filter((e) => {
      const hay = `${e.title || ""} ${e.venue_name || ""} ${e.address || ""}`.toLowerCase();
      return hay.includes(q);
    });
  }

  // 距離ソート (WeakMap keyed by event object to avoid duplicate-ID collisions)
  let distCache = null;
  if (sortByDistance && userLocation) {
    distCache = new WeakMap();
    for (const e of items) {
      const lat = parseFiniteCoord(e.lat);
      const lng = parseFiniteCoord(e.lng);
      distCache.set(e, lat !== null && lng !== null ? haversineDist(userLocation.lat, userLocation.lng, lat, lng) : Infinity);
    }
    items.sort((a, b) => distCache.get(a) - distCache.get(b));
  }

  // ステータス表示
  const days = Math.round((cutoff - fromDate) / 86400000);
  const warning = lastWarningText ? ` / ${lastWarningText}` : "";
  dateEl.textContent = `${lastDateText} (JST) のイベント ${lastFetchedItems.length}件取得`;
  setStatus(`表示件数: ${items.length}/${totalInRange}件（${days}日間）${warning}`);
  updateTabBadge(items.length);
  render(items, { autoFit, distCache });
  syncUrlParams();
  savePrefsToStorage();
}

async function loadMetadata() {
  try {
    const res = await fetch("./data/metadata.json");
    if (!res.ok) throw new Error(`HTTP ${res.status}`);
    const data = await res.json();
    REGION_GROUPS = data.regions || [];
    PREF_CENTERS = data.pref_centers || {};
    SOURCE_TO_PREF = data.source_to_pref || {};
    VALID_PREFS = new Set();
    for (const region of REGION_GROUPS) {
      for (const pref of region.prefs) VALID_PREFS.add(pref);
    }
  } catch (err) {
    console.error("Failed to load metadata:", err);
    setStatus("地域フィルタの読み込みに失敗しました。再読み込みしてください。");
  }
}

function hideMapLoading() {
  const el = document.getElementById("mapLoading");
  if (el) el.classList.add("hidden");
}

async function loadEvents() {
  setStatus("データ取得中...");
  const url = "./data/events.json";

  try {
    const res = await fetch(url);
    if (!res.ok) throw new Error(`HTTP ${res.status}`);
    const data = await res.json();

    lastFetchedItems = data.items.filter(e => e.starts_at).sort((a, b) => String(a.starts_at).localeCompare(String(b.starts_at)));
    lastDateText = data.date_jst;
    lastWarningText = data.warning || "";
    hideMapLoading();
    applyFiltersAndRender({ autoFit: selectedPrefs.size === 0 });
  } catch (err) {
    hideMapLoading();
    const isOffline = !navigator.onLine;
    const msg = isOffline ? "オフラインです。接続を確認してください。" : `取得失敗: ${err.message}`;
    setStatus(msg);
    // Show retry button
    const retryBtn = document.createElement("button");
    retryBtn.type = "button";
    retryBtn.textContent = "再読み込み";
    retryBtn.style.cssText = "margin-top:8px;width:auto;padding:8px 20px;font-size:14px;";
    retryBtn.addEventListener("click", () => { retryBtn.remove(); loadEvents(); });
    statusEl.appendChild(document.createElement("br"));
    statusEl.appendChild(retryBtn);
    render([], { autoFit: false, isError: true });
  }
}

const searchInputEl = document.getElementById("searchInput");
searchInputEl.addEventListener("input", () => {
  clearTimeout(searchDebounceTimer);
  searchDebounceTimer = setTimeout(() => {
    searchQuery = searchInputEl.value.trim();
    applyFiltersAndRender({ autoFit: false });
  }, 250);
});

selectAllBtnEl.addEventListener("click", () => {
  for (const region of REGION_GROUPS) {
    for (const pref of region.prefs) selectedPrefs.add(pref);
  }
  applyFiltersAndRender({ autoFit: false });
});
clearAllBtnEl.addEventListener("click", () => {
  selectedPrefs.clear();
  applyFiltersAndRender({ autoFit: false });
});
const nearbyBtn = document.getElementById("nearbyBtn");
nearbyBtn.addEventListener("click", () => {
  if (sortByDistance) {
    sortByDistance = false;
    userLocation = null;
    nearbyBtn.classList.remove("active");
    nearbyBtn.textContent = "現在地から近い順";
    if (userLocationMarker) {
      map.removeLayer(userLocationMarker);
      userLocationMarker = null;
    }
    applyFiltersAndRender({ autoFit: false });
    return;
  }
  if (!navigator.geolocation) {
    setStatus("位置情報に対応していません");
    return;
  }
  nearbyBtn.textContent = "取得中...";
  nearbyBtn.disabled = true;
  navigator.geolocation.getCurrentPosition(
    (pos) => {
      nearbyBtn.disabled = false;
      userLocation = { lat: pos.coords.latitude, lng: pos.coords.longitude };
      sortByDistance = true;
      nearbyBtn.classList.add("active");
      nearbyBtn.textContent = "現在地から近い順 (解除)";
      if (userLocationMarker) map.removeLayer(userLocationMarker);
      userLocationMarker = L.circleMarker([userLocation.lat, userLocation.lng], {
        radius: 9,
        color: "#fff",
        weight: 3,
        fillColor: "#4285f4",
        fillOpacity: 1,
      }).addTo(map).bindPopup("現在地");
      map.setView([userLocation.lat, userLocation.lng], 14);
      applyFiltersAndRender({ autoFit: false });
    },
    (err) => {
      nearbyBtn.disabled = false;
      nearbyBtn.textContent = "現在地から近い順";
      setStatus(`位置情報を取得できません: ${err.message}`);
    },
    { enableHighAccuracy: true, timeout: 10000 }
  );
});

document.getElementById("fromDate").addEventListener("change", () => {
  updatePresetHighlight();
  applyFiltersAndRender({ autoFit: false });
});
document.getElementById("untilDate").addEventListener("change", () => {
  updatePresetHighlight();
  applyFiltersAndRender({ autoFit: false });
});

function computeWeekendRange(today) {
  const dow = today.getDay();
  if (dow === 0) {
    return {
      from: new Date(today.getTime() - 86400000),
      until: today,
    };
  }
  if (dow === 6) {
    return {
      from: today,
      until: new Date(today.getTime() + 86400000),
    };
  }
  const satOffset = 6 - dow;
  const sat = new Date(today.getTime() + satOffset * 86400000);
  const sun = new Date(sat.getTime() + 86400000);
  return { from: sat, until: sun };
}

function computePresetRange(preset) {
  const today = getJstToday();
  if (preset === "today") {
    return { from: today, until: today };
  }
  if (preset === "tomorrow") {
    const tmr = new Date(today.getTime() + 86400000);
    return { from: tmr, until: tmr };
  }
  if (preset === "weekend") {
    return computeWeekendRange(today);
  }
  if (preset === "next-weekend") {
    const thisWeekend = computeWeekendRange(today);
    return {
      from: new Date(thisWeekend.from.getTime() + 7 * 86400000),
      until: new Date(thisWeekend.until.getTime() + 7 * 86400000),
    };
  }
  return {
    from: today,
    until: new Date(today.getTime() + Number(preset) * 86400000),
  };
}

function updatePresetHighlight() {
  const currentFrom = document.getElementById("fromDate").value;
  const currentUntil = document.getElementById("untilDate").value;
  document.querySelectorAll(".date-presets button").forEach((btn) => {
    const range = computePresetRange(btn.dataset.preset);
    const matchFrom = currentFrom === formatDateValue(range.from);
    const matchUntil = currentUntil === formatDateValue(range.until);
    btn.classList.toggle("active", matchFrom && matchUntil);
  });
}

document.querySelectorAll(".date-presets button").forEach((btn) => {
  btn.addEventListener("click", () => {
    const range = computePresetRange(btn.dataset.preset);
    document.getElementById("fromDate").value = formatDateValue(range.from);
    document.getElementById("untilDate").value = formatDateValue(range.until);
    updatePresetHighlight();
    applyFiltersAndRender({ autoFit: false });
  });
});

// モバイルタブ切り替え
const mobileTabs = document.querySelectorAll(".mobile-tab");
const sideEl = document.querySelector(".side");
const mainEl = document.querySelector("main");

let currentTab = "";
function switchTab(target, pushState = true) {
  if (target === currentTab) return;
  currentTab = target;
  mobileTabs.forEach((t) => {
    const isActive = t.dataset.tab === target;
    t.classList.toggle("active", isActive);
    t.setAttribute("aria-selected", String(isActive));
  });
  sideEl.classList.toggle("show", target === "list");
  mainEl.classList.toggle("show", target === "map");
  if (target === "map") map.invalidateSize();
  // Android戻るボタン対応: タブ遷移時にhistory state追加
  if (pushState && isMobile()) {
    history.pushState({ tab: target }, "");
  }
}

// Android戻るボタンでタブを戻す
window.addEventListener("popstate", (e) => {
  if (!isMobile()) return;
  if (e.state && e.state.tab) {
    switchTab(e.state.tab, false);
  } else if (currentTab === "list") {
    switchTab("map", false);
  }
});

function isMobile() {
  return window.matchMedia("(max-width: 900px)").matches;
}

function updateTabBadge(count) {
  const listTab = document.querySelector('.mobile-tab[data-tab="list"]');
  if (listTab) {
    listTab.textContent = "";
    listTab.appendChild(document.createTextNode("リスト "));
    const badge = document.createElement("span");
    badge.className = "tab-badge";
    badge.textContent = `(${count})`;
    listTab.appendChild(badge);
  }
}

mobileTabs.forEach((tab) => {
  tab.addEventListener("click", () => switchTab(tab.dataset.tab));
});

// スワイプでタブ切り替え
let touchStartX = 0;
let touchStartY = 0;
const SWIPE_THRESHOLD = 50;
const layoutEl = document.querySelector(".layout");

let touchStartTarget = null;
layoutEl.addEventListener("touchstart", (e) => {
  touchStartX = e.touches[0].clientX;
  touchStartY = e.touches[0].clientY;
  touchStartTarget = e.target;
}, { passive: true });

layoutEl.addEventListener("touchend", (e) => {
  if (!isMobile()) return;
  // マップ・input・button上のスワイプは無視（パン/操作と干渉防止）
  if (touchStartTarget && (touchStartTarget.closest("#map") || touchStartTarget.closest("input") || touchStartTarget.closest("button"))) return;
  const dx = e.changedTouches[0].clientX - touchStartX;
  const dy = e.changedTouches[0].clientY - touchStartY;
  if (Math.abs(dx) > SWIPE_THRESHOLD && Math.abs(dx) > Math.abs(dy) * 2) {
    if (dx < 0 && sideEl.classList.contains("show")) switchTab("map");
    else if (dx > 0 && mainEl.classList.contains("show")) switchTab("list");
  }
}, { passive: true });

// 初期状態: モバイルではタブ復元 + フィルター折りたたみ
if (isMobile()) {
  // PWAショートカット(?preset=等)からの起動時はsessionStorage復元をスキップ
  const hasFreshIntent = location.search.length > 0;
  const savedTab = hasFreshIntent ? "map" : (sessionStorage.getItem("currentTab") || "map");
  switchTab(savedTab, false);
  history.replaceState({ tab: savedTab }, "");
  const controlsSection = document.querySelector(".controls-section");
  if (controlsSection) controlsSection.removeAttribute("open");
}

// タブ状態をsessionStorageに保存（リロード対応）
window.addEventListener("beforeunload", () => {
  if (isMobile()) sessionStorage.setItem("currentTab", currentTab);
});

// リセットボタン
document.getElementById("resetBtn").addEventListener("click", () => {
  selectedPrefs.clear();
  searchQuery = "";
  document.getElementById("searchInput").value = "";
  sortByDistance = false;
  userLocation = null;
  nearbyBtn.classList.remove("active");
  nearbyBtn.textContent = "現在地から近い順";
  if (userLocationMarker) {
    map.removeLayer(userLocationMarker);
    userLocationMarker = null;
  }
  initDateRange();
  updatePresetHighlight();
  map.setView([35.9, 139.7], 8);
  applyFiltersAndRender({ autoFit: false });
});

// ビューポート高さ安定化（iOS Safari アドレスバー伸縮対策）+ ヘッダー高さ計測
function syncLayout() {
  const vh = window.innerHeight * 0.01;
  document.documentElement.style.setProperty("--vh", vh + "px");
  const header = document.querySelector("header");
  if (header) {
    document.documentElement.style.setProperty("--header-h", header.offsetHeight + "px");
  }
}
syncLayout();
window.addEventListener("resize", syncLayout);

// --- Initialization ---
async function init() {
  initDateRange();
  await loadMetadata();
  restorePrefsFromStorage();
  restoreFromUrl();
  initRegionFilters();
  updatePresetHighlight();
  if (selectedPrefs.size > 0) fitMapToSelection();
  loadEvents();
}

init().catch((err) => {
  console.error("Fatal init error:", err);
  const statusEl = document.getElementById("status");
  if (statusEl) statusEl.textContent = `初期化エラー: ${err.message}。ページを再読み込みしてください。`;
});

window.addEventListener("unhandledrejection", (ev) => {
  console.error("Unhandled rejection:", ev.reason);
});
