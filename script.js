/* =========================================================
TRUEMARK 5.6 — AI PRODUCT RECOGNITION
Cloudflare Workers AI + Barcode Lookup

IMPORTANT:
Product recognition is NOT authenticity verification.
========================================================= */


/* =========================
MANUFACTURER AUTH CODE CHECK
========================= */

async function verifyAuthCodeConsumer(rawCode, resultEl) {
  const code = String(rawCode || "").trim();
  const target =
    resultEl ||
    document.getElementById("authCodeResult") ||
    document.getElementById("scanResult");

  if (!code) {
    if (typeof showToast === "function") showToast("Enter an authentication code");
    return;
  }

  if (target) {
    target.hidden = false;
    target.className = "auth-code-result";
    if (target.id === "scanResult") {
      target.className = "scan-result";
      target.innerHTML = "<p>Checking authentication code…</p>";
    } else {
      target.textContent = "Checking authentication code…";
    }
  }
  if (scannerStatus) scannerStatus.textContent = "Checking manufacturer authentication code…";

  try {
    const base =
      (typeof API_URL === "string" && API_URL.replace(/\/recognize\/?$/, "")) ||
      "https://truemark-ai.edialeeghonghon.workers.dev";
    const response = await fetch(base + "/verify/auth-code", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ code: code })
    });
    let data;
    try {
      data = await response.json();
    } catch {
      throw new Error("Invalid response from TrueMark server.");
    }

    const status = String(data.status || data.classification || "").toLowerCase();
    const title = data.title || "Authentication code check";
    const message =
      data.message ||
      data.error ||
      "No additional detail returned.";
    const authenticated = !!(data.authenticated || (data.extra && data.extra.authenticated));
    const scanCount =
      data.scan_count != null
        ? data.scan_count
        : data.extra && data.extra.scan_count != null
        ? data.extra.scan_count
        : null;
    const disclaimer =
      data.disclaimer ||
      (data.extra && data.extra.disclaimer) ||
      "This checks a manufacturer-issued code only. It is not a NAFDAC registration check and does not prove the physical item is genuine by itself.";

    let tone = "is-warn";
    if (status === "authenticated" || authenticated) tone = "is-ok";
    if (status === "high_risk" || status === "revoked") tone = "is-bad";
    if (status === "unverified" || status === "not_found") tone = "is-warn";

    const html =
      "<strong>" +
      (typeof escapeHTML === "function" ? escapeHTML(title) : title) +
      "</strong>" +
      "<p>" +
      (typeof escapeHTML === "function" ? escapeHTML(message) : message) +
      "</p>" +
      (scanCount != null
        ? "<p><small>Scan count recorded: " +
          String(scanCount) +
          "</small></p>"
        : "") +
      "<p class=\"buy-note\">" +
      (typeof escapeHTML === "function" ? escapeHTML(disclaimer) : disclaimer) +
      "</p>";

    if (target) {
      target.hidden = false;
      if (target.id === "scanResult") {
        target.className = "scan-result";
        target.innerHTML =
          '<div class="auth-code-result ' +
          tone +
          '">' +
          html +
          "</div>" +
          '<button id="scanAgain" class="scan-again-button" type="button">Scan another product</button>';
        if (typeof addScanAgainButton === "function") addScanAgainButton();
      } else {
        target.className = "auth-code-result " + tone;
        target.innerHTML = html;
      }
    }

    if (typeof saveScan === "function") {
      saveScan(
        code,
        title,
        "Auth code · " + (status || "check")
      );
    }
    if (scannerStatus) {
      scannerStatus.textContent = title;
    }
  } catch (error) {
    const msg = error && error.message ? error.message : "Could not verify code.";
    if (target) {
      target.hidden = false;
      target.className =
        target.id === "scanResult" ? "scan-result" : "auth-code-result is-bad";
      target.innerHTML =
        "<strong>Verification unavailable</strong><p>" +
        (typeof escapeHTML === "function" ? escapeHTML(msg) : msg) +
        "</p>";
    }
    if (scannerStatus) scannerStatus.textContent = msg;
  }
}


document.addEventListener("DOMContentLoaded", () => {

const $ = id => document.getElementById(id);

const API_URL =
"https://truemark-ai.edialeeghonghon.workers.dev/recognize";

const HISTORY_KEY = "truemarkScanHistory";

const scanButton = $("scanButton");
const navScan = $("navScan");
const scannerModal = $("scannerModal");
const closeScanner = $("closeScanner");
const startCameraButton = $("startCamera");
const labelScanButton = $("labelScanButton");
const labelImageInput = $("labelImageInput");
const scannerStatus = $("scannerStatus");
const scanResult = $("scanResult");
const historyList = $("historyList");
const toast = $("toast");

let html5QrCode = null;
let cameraRunning = false;
let startingCamera = false;
let processingScan = false;

let lastSearchContext = null;
let lastFdaRecalls = []; // { query, products } for back-to-results


if (labelImageInput) {
labelImageInput.multiple = true;
labelImageInput.accept = "image/*";
}

/* =========================
GENERAL HELPERS
========================= */

function showToast(message) {
if (!toast) return;

toast.textContent = message;  
toast.classList.add("show");  

clearTimeout(showToast.timer);  

showToast.timer = setTimeout(() => {  
  toast.classList.remove("show");  
}, 3000);

}

function escapeHTML(value) {
  return String(value ?? "").replace(/[&<>"']/g, (ch) => {
    switch (ch) {
      case "&": return "&amp;";
      case "<": return "&lt;";
      case ">": return "&gt;";
      case '"': return "&quot;";
      case "'": return "&#39;";
      default: return ch;
    }
  });
}

const API_BASE = "https://truemark-ai.edialeeghonghon.workers.dev";

function getAuthToken() {
  try {
    return localStorage.getItem("truemark_auth_token") || localStorage.getItem("truemarkAuthToken") || "";
  } catch {
    return "";
  }
}

function getHistory() {
  try {
    const data = JSON.parse(localStorage.getItem(HISTORY_KEY) || "[]");
    return Array.isArray(data) ? data : [];
  } catch {
    return [];
  }
}

function setLocalHistory(list) {
  localStorage.setItem(HISTORY_KEY, JSON.stringify((list || []).slice(0, 40)));
}

async function pushHistoryToCloud(identifier, name, method) {
  const token = getAuthToken();
  if (!token) return;
  try {
    await fetch(API_BASE + "/auth/history", {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        Authorization: "Bearer " + token
      },
      body: JSON.stringify({
        identifier: identifier || "",
        product_name: name || "",
        method: method || "Scanned"
      })
    });
  } catch (error) {
    console.warn("Cloud history save failed:", error);
  }
}

async function fetchCloudHistory() {
  const token = getAuthToken();
  if (!token) return null;
  try {
    const response = await fetch(API_BASE + "/auth/history", {
      method: "GET",
      headers: { Authorization: "Bearer " + token }
    });
    const data = await response.json();
    if (!response.ok || !data.success) return null;
    return (data.history || []).map((row) => ({
      barcode: row.identifier || "",
      name: row.product_name || "Product scan",
      method: row.method || "Scanned",
      date: row.created_at
        ? new Date(row.created_at).toLocaleString()
        : "",
      cloud: true
    }));
  } catch (error) {
    console.warn("Cloud history load failed:", error);
    return null;
  }
}

function saveScan(identifier, name, method) {
  try {
    const history = getHistory();
    history.unshift({
      barcode: identifier || "No barcode",
      name: name || "Product scan",
      method: method || "Scanned",
      date: new Date().toLocaleString()
    });
    setLocalHistory(history);
    
/* Share / WhatsApp / watchlist / history filters */
document.addEventListener("click", function (ev) {
  const t = ev.target;
  if (!t || !t.closest) return;

  const wa = t.closest(".whatsapp-share-btn");
  if (wa) {
    ev.preventDefault();
    const box = document.getElementById("scanResult") || document.getElementById("authCodeResult");
    const titleEl = box ? box.querySelector("h3, .auth-card-title, strong") : null;
    const title = titleEl ? titleEl.textContent : "TrueMark check";
    const lines = [];
    if (box) {
      box.querySelectorAll(".product-details p, .auth-card-lead").forEach(function (p) {
        const text = (p.textContent || "").trim();
        if (text) lines.push(text);
      });
    }
    if (typeof whatsAppShareResult === "function") whatsAppShareResult(title, lines.slice(0, 8));
    return;
  }

  const sw = t.closest(".save-watch-btn");
  if (sw) {
    ev.preventDefault();
    const box = document.getElementById("scanResult");
    let name = "";
    let brand = "";
    let barcode = "";
    if (box) {
      box.querySelectorAll(".product-details p").forEach(function (p) {
        const text = (p.textContent || "").trim();
        if (/^Product:/i.test(text)) name = text.replace(/^Product:\s*/i, "");
        if (/^Brand:/i.test(text)) brand = text.replace(/^Brand:\s*/i, "");
        if (/^Barcode:/i.test(text)) barcode = text.replace(/^Barcode:\s*/i, "");
      });
    }
    if (!name) name = "Saved product";
    if (typeof addToWatchlist === "function") addToWatchlist({ name: name, brand: brand, barcode: barcode });
    return;
  }

  const wi = t.closest(".watch-item");
  if (wi) {
    const n = wi.getAttribute("data-watch-name");
    const search = document.getElementById("productSearch");
    if (search && n) {
      search.value = n;
      const form = document.getElementById("searchForm");
      if (form) {
        if (form.requestSubmit) form.requestSubmit();
        else form.dispatchEvent(new Event("submit", { cancelable: true, bubbles: true }));
      }
    }
  }
});

function applyHistoryFilter(filter) {
  const items = document.querySelectorAll("#historyList .history-item");
  items.forEach(function (el) {
    const kind = el.getAttribute("data-kind") || "";
    let show = true;
    if (filter === "matched") show = kind === "matched";
    else if (filter === "unmatched") show = kind === "unmatched";
    el.style.display = show ? "" : "none";
  });
}

document.addEventListener("click", function (ev) {
  const btn = ev.target && ev.target.closest ? ev.target.closest(".history-filter") : null;
  if (!btn) return;
  ev.preventDefault();
  document.querySelectorAll(".history-filter").forEach(function (b) {
    b.classList.remove("active");
  });
  btn.classList.add("active");
  applyHistoryFilter(btn.getAttribute("data-filter") || "all");
});


displayHistory();
if (typeof renderWatchlist === "function") renderWatchlist();
    if (typeof pushHistoryToCloud === "function") {
      pushHistoryToCloud(identifier, name, method);
    }
  } catch (error) {
    console.warn("History error:", error);
  }
}

function renderHistoryItems(history) {
  if (!historyList) return;
  if (!history.length) {
    historyList.innerHTML =
      '<div class="empty-state">' +
      '<span class="empty-icon">▦</span>' +
      "<h3>No scans yet</h3>" +
      "<p>Products you scan will appear here.</p>" +
      "</div>";
    return;
  }
  historyList.innerHTML = history
    .map((item) => {
      const blob = (
        (item.name || "") +
        " " +
        (item.method || "") +
        " " +
        (item.barcode || "")
      ).toLowerCase();
      const unmatched = /no match|not found|unavailable|not identified|no catalogue|lookup unavailable/.test(
        blob
      );
      const kind = unmatched ? "unmatched" : "matched";
      return (
        '<div class="history-item history-item--' +
        kind +
        '" data-kind="' +
        kind +
        '"><div><strong>' +
        escapeHTML(item.name) +
        "</strong><small>" +
        escapeHTML(item.method || "Scanned") +
        " · " +
        escapeHTML(item.barcode || "") +
        "</small><small>" +
        escapeHTML(item.date || "") +
        (item.cloud ? " · account" : "") +
        '</small></div><span class="history-badge">' +
        (unmatched ? "No match" : "Logged") +
        "</span></div>"
      );
    })
    .join("");
}

function displayHistory() {
  if (!historyList) return;
  const local = getHistory();
  renderHistoryItems(local);
  fetchCloudHistory().then((cloud) => {
    if (!cloud || !cloud.length) return;
    // Prefer account history when signed in
    renderHistoryItems(cloud);
  });
}

function clearHistoryLocal() {
  try {
    localStorage.removeItem(HISTORY_KEY);
  } catch (error) {
    console.warn(error);
  }
}

async function clearAllHistory() {
  clearHistoryLocal();
  const token = getAuthToken();
  if (token) {
    try {
      await fetch(API_BASE + "/auth/history", {
        method: "DELETE",
        headers: { Authorization: "Bearer " + token }
      });
    } catch (error) {
      console.warn("Cloud history clear failed:", error);
    }
  }
  displayHistory();
  showToast("History cleared");
}

async function loadSafetyAlerts() {
  const panel = document.getElementById("alertsPanel");
  if (!panel) return;

  panel.hidden = false;
  panel.innerHTML =
    '<div class="alerts-shell alerts-loading">' +
    '<p class="alerts-loading-text">Fetching safety updates…</p>' +
    '<div class="alerts-spinner"></div>' +
    "</div>";

  try {
    const base =
      (typeof API_URL === "string" && API_URL.replace(/\/recognize\/?$/, "")) ||
      "https://truemark-ai.edialeeghonghon.workers.dev";
    const response = await fetch(base + "/alerts/safety");
    const data = await response.json().catch(() => ({}));
    const items = (data && data.alerts) || [];
    if (!items.length) {
      panel.innerHTML =
        '<div class="alerts-shell"><p class="buy-note">No live alerts right now. Check NAFDAC and FDA channels for official notices.</p>' +
        '<p><a href="https://www.nafdac.gov.ng/" target="_blank" rel="noopener">NAFDAC</a> · ' +
        '<a href="https://www.fda.gov/safety/recalls-market-withdrawals-safety-alerts" target="_blank" rel="noopener">FDA recalls</a></p></div>';
      return;
    }
    panel.innerHTML =
      '<div class="alerts-shell">' +
      items
        .slice(0, 8)
        .map(function (a) {
          return (
            "<article class=\"alert-item\"><strong>" +
            escapeHTML(a.title || "Alert") +
            "</strong><p>" +
            escapeHTML(a.summary || a.description || "") +
            "</p></article>"
          );
        })
        .join("") +
      "</div>";
  } catch (e) {
    panel.innerHTML =
      '<div class="alerts-shell"><p class="buy-note">Could not load alerts. ' +
      escapeHTML(e.message || "") +
      "</p></div>";
  }
}

const viewHistory = $("viewHistory");
if (viewHistory) {
  viewHistory.addEventListener("click", () => {
    const section = $("history");
    if (section) section.scrollIntoView({ behavior: "smooth" });
  });
}

const clearHistoryBtn = $("clearHistory");
if (clearHistoryBtn) {
  clearHistoryBtn.addEventListener("click", () => {
    if (confirm("Clear recent activity on this device" + (getAuthToken() ? " and your account history?" : "?"))) {
      clearAllHistory();
    }
  });
}

const alertsCard = $("alerts");
if (alertsCard) {
  alertsCard.style.cursor = "pointer";
  alertsCard.addEventListener("click", () => {
    loadSafetyAlerts();
  });
}









const NAFDAC_VERIFY_URL =
  "https://truemark-ai.edialeeghonghon.workers.dev/verify/nafdac";

async function verifyNafdacOnTrueMark(nafdacNumber) {
  const response = await fetch(NAFDAC_VERIFY_URL, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({
      nafdac_number: String(nafdacNumber || "").trim()
    })
  });

  let data;
  try {
    data = await response.json();
  } catch {
    throw new Error("Invalid response from TrueMark NAFDAC check.");
  }

  if (!response.ok || data.success === false) {
    throw new Error(data.error || data.message || "NAFDAC check failed.");
  }

  return data;
}

async function runNafdacCheckAndShow(nafdacNumber) {
  if (!scanResult) return;

  scanResult.innerHTML = `
    <h3>Checking NAFDAC number…</h3>
    <p>${escapeHTML(String(nafdacNumber || ""))}</p>
  `;
  scanResult.hidden = false;

  try {
    const data = await verifyNafdacOnTrueMark(nafdacNumber);
    renderNafdacCheckResult(data);
    saveScan(
      data.nafdac_number || nafdacNumber,
      data.title || "NAFDAC check",
      "TrueMark NAFDAC"
    );
  } catch (error) {
    scanResult.innerHTML = `
      <h3>NAFDAC check could not be completed</h3>
      <p>${escapeHTML(error.message || "Network error")}</p>
      <p>
        You can still verify manually on
        <a href="https://registration.nafdac.gov.ng/" target="_blank" rel="noopener noreferrer">NAPAMS</a>
        or
        <a href="https://greenbook.nafdac.gov.ng/" target="_blank" rel="noopener noreferrer">Greenbook</a>.
      </p>
      <button id="scanAgain" class="scan-again-button" type="button">Scan another product</button>
    `;
    addScanAgainButton();
  }
}

function renderNafdacCheckResult(data) {
  if (!scanResult) return;

  const number = data.nafdac_number || "";
  const steps = Array.isArray(data.how_to_check) ? data.how_to_check : [];
  const napams = (data.official_links && data.official_links.napams)
    ? data.official_links.napams
    : "https://registration.nafdac.gov.ng/";
  const greenbook = (data.official_links && data.official_links.greenbook)
    ? data.official_links.greenbook
    : "https://greenbook.nafdac.gov.ng/";

  let stepsHtml = "";
  for (let i = 0; i < steps.length; i++) {
    stepsHtml += "<li>" + escapeHTML(steps[i]) + "</li>";
  }

  scanResult.innerHTML =
    "<h3>" + escapeHTML(data.title || "NAFDAC check") + "</h3>" +
    "<p><strong>Status:</strong> " + escapeHTML(data.status || "official_check_required") + "</p>" +
    '<div class="verification-warning" style="border-left:4px solid #0b6e4f;">' +
      "<strong>NAFDAC number</strong>" +
      '<p style="font-size:1.25rem;font-weight:700;">' + escapeHTML(number) + "</p>" +
      "<p>" + escapeHTML(data.message || "") + "</p>" +
    "</div>" +
    '<div class="product-details">' +
      "<strong>How to complete the official check</strong>" +
      "<ol>" + stepsHtml + "</ol>" +
    "</div>" +
    '<p style="display:flex;flex-direction:column;gap:8px;">' +
      '<button id="copyNafdacBtn" class="scan-again-button" type="button">Copy NAFDAC number</button>' +
      '<a class="scan-again-button" style="text-align:center;text-decoration:none;" href="' + escapeHTML(napams) + '" target="_blank" rel="noopener noreferrer">Open NAPAMS Verify Product</a>' +
      '<a class="scan-again-button" style="text-align:center;text-decoration:none;" href="' + escapeHTML(greenbook) + '" target="_blank" rel="noopener noreferrer">Open NAFDAC Greenbook</a>' +
    "</p>" +
    '<div class="verification-warning">' +
      "<strong>Registration is not authenticity</strong>" +
      "<p>" + escapeHTML(data.disclaimer || "A registration record does not prove this physical item is genuine.") + "</p>" +
    "</div>" +
    '<button id="scanAgain" class="scan-again-button" type="button">Scan another product</button>';

  scanResult.hidden = false;

  const copyBtn = $("copyNafdacBtn");
  if (copyBtn) {
    copyBtn.addEventListener("click", async () => {
      try {
        await navigator.clipboard.writeText(number);
        showToast("NAFDAC number copied");
      } catch {
        showToast("Copy failed — select the number manually");
      }
    });
  }

  addScanAgainButton();

  if (scannerStatus) {
    scannerStatus.textContent =
      "NAFDAC number ready. Complete the official check on NAFDAC portals.";
  }
}

  


const manualNafdacBtn = $("manualNafdacBtn");
const manualNafdacInput = $("manualNafdacInput");

if (manualNafdacBtn && manualNafdacInput) {
  manualNafdacBtn.addEventListener("click", () => {
    const value = manualNafdacInput.value.trim();
    if (!value) {
      showToast("Enter a NAFDAC number first");
      return;
    }
    openScanner();
    runNafdacCheckAndShow(value);
  });
}

/* =========================
INITIALISE TRUEMARK
========================= */
displayHistory();

console.log("TrueMark 2.0 barcode intelligence initialised.");

});


/* Splash screen */
(function () {
  function hideSplash() {
    const el = document.getElementById("appSplash");
    if (!el) return;
    el.classList.add("is-done");
    el.setAttribute("aria-hidden", "true");
    setTimeout(function () {
      if (el && el.parentNode) el.parentNode.removeChild(el);
    }, 600);
  }
  window.addEventListener("load", function () {
    setTimeout(hideSplash, 1600);
  });
  // fallback if load already fired
  if (document.readyState === "complete") {
    setTimeout(hideSplash, 1600);
  }
})();
