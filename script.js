/* =========================================================
   TrueMark consumer app — product check UI
   Recognition is NOT physical authenticity verification.
   ========================================================= */

(function () {
  "use strict";

  const API_BASE = "https://truemark-ai.edialeeghonghon.workers.dev";
  const HISTORY_KEY = "truemarkScanHistory";
  const WATCH_KEY = "truemarkWatchlist";
  const AUTH_TOKEN_KEY = "truemark_auth_token";

  function $(id) {
    return document.getElementById(id);
  }

  function escapeHTML(value) {
    return String(value == null ? "" : value)
      .replace(/&/g, "&amp;")
      .replace(/</g, "&lt;")
      .replace(/>/g, "&gt;")
      .replace(/"/g, "&quot;");
  }

  function showToast(message) {
    const toast = $("toast");
    if (!toast) return;
    toast.textContent = message;
    toast.classList.add("show");
    clearTimeout(showToast._t);
    showToast._t = setTimeout(function () {
      toast.classList.remove("show");
    }, 2800);
  }

  function getAuthToken() {
    try {
      return (
        localStorage.getItem(AUTH_TOKEN_KEY) ||
        localStorage.getItem("truemarkAuthToken") ||
        ""
      );
    } catch (e) {
      return "";
    }
  }

  /* ---------- History ---------- */
  function getHistory() {
    try {
      return JSON.parse(localStorage.getItem(HISTORY_KEY) || "[]");
    } catch (e) {
      return [];
    }
  }

  function setHistory(list) {
    localStorage.setItem(HISTORY_KEY, JSON.stringify((list || []).slice(0, 40)));
  }

  function historyKey(identifier, name) {
    var id = String(identifier || "").trim().toLowerCase();
    var nm = String(name || "").trim().toLowerCase();
    // Prefer barcode-like keys; otherwise product name
    if (/^\d{8,14}$/.test(id)) return "bc:" + id;
    if (id && id !== nm && id.length >= 3) return "q:" + id;
    if (nm) return "n:" + nm;
    return "q:" + (id || nm || "unknown");
  }

  function saveScan(identifier, name, method) {
    try {
      var barcode = String(identifier || "").trim();
      var productName = String(name || "Product scan").trim() || "Product scan";
      var meth = String(method || "Scanned").trim() || "Scanned";
      var key = historyKey(barcode, productName);

      var history = getHistory().filter(function (item) {
        var existingKey = item.key || historyKey(item.barcode, item.name);
        return existingKey !== key;
      });

      history.unshift({
        id: "h" + Date.now().toString(36) + Math.random().toString(36).slice(2, 7),
        key: key,
        barcode: barcode,
        name: productName,
        method: meth,
        date: new Date().toLocaleString()
      });
      setHistory(history);
      displayHistory();
    } catch (e) {
      console.warn(e);
    }
  }

  function reopenHistoryItem(item) {
    if (!item) return;
    var q = String(item.barcode || "").trim();
    var name = String(item.name || "").trim();
    // Prefer real barcode
    if (/^\d{8,14}$/.test(q)) {
      if ($("productSearch")) $("productSearch").value = q;
      if (typeof lookupBarcode === "function") {
        lookupBarcode(q);
        return;
      }
    }
    // Prefer searchable product name over status messages
    var query = name;
    if (!query || /no match|not found|unavailable|not identified|no catalogue|lookup unavailable|possible matches|name search/i.test(query)) {
      query = q || name;
    }
    // Drop pure status strings
    if (!query || /no match|not found|unavailable|not identified|no catalogue|lookup unavailable|possible matches/i.test(query)) {
      showToast("Nothing to re-open for this entry");
      return;
    }
    if ($("productSearch")) $("productSearch").value = query;
    if (typeof searchByName === "function") {
      searchByName(query);
    } else {
      showToast("Search is not ready yet");
    }
  }

  function renderHistoryItems(history) {
    const historyList = $("historyList");
    if (!historyList) return;
    if (!history.length) {
      historyList.innerHTML =
        '<div class="empty-state"><span class="empty-icon">▦</span><h3>No checks yet</h3><p>Scan a barcode, photograph a label, or try a name below.</p>' +
        '<div class="tm-try-chips">' +
        ["Lonart", "Nixoderm", "Minoxidil 5%", "Dettol", "Indomie", "Coca-Cola"]
          .map(function (t) {
            return '<button type="button" class="tm-chip" data-tm-try="' + t + '">' + t + "</button>";
          })
          .join("") +
        "</div></div>";
      return;
    }
    historyList.innerHTML = history
      .map(function (item, index) {
        const blob = ((item.name || "") + " " + (item.method || "")).toLowerCase();
        const unmatched = /no match|not found|unavailable|not identified|no catalogue|lookup unavailable/.test(
          blob
        );
        const kind = unmatched ? "unmatched" : "matched";
        const id = item.id || ("idx:" + index);
        const reopenQuery = escapeHTML(String(item.barcode || item.name || ""));
        return (
          '<div class="history-item history-item--' +
          kind +
          '" data-kind="' +
          kind +
          '" data-id="' +
          escapeHTML(String(id)) +
          '" data-history-reopen="1" role="button" tabindex="0" title="Tap to open again" style="cursor:pointer;">' +
          '<div class="history-item-main">' +
          "<strong>" +
          escapeHTML(item.name || "Scan") +
          "</strong><small>" +
          escapeHTML(item.method || "Scanned") +
          (item.barcode ? " · " + escapeHTML(item.barcode) : "") +
          "</small><small>" +
          escapeHTML(item.date || "") +
          '</small></div><div class="history-item-actions">' +
          '<button type="button" class="history-delete-btn" data-delete-id="' +
          escapeHTML(String(id)) +
          '" title="Remove" aria-label="Remove this history item">×</button>' +
          '<span class="history-badge">' +
          (unmatched ? "No match" : "Open") +
          "</span></div></div>"
        );
      })
      .join("");
  }

  function displayHistory() {
    // One-time cleanup of legacy duplicates already stored on device
    try {
      var raw = getHistory();
      var seen = {};
      var cleaned = [];
      raw.forEach(function (item) {
        var k = item.key || historyKey(item.barcode, item.name);
        if (seen[k]) return;
        seen[k] = 1;
        item.key = k;
        cleaned.push(item);
      });
      if (cleaned.length !== raw.length) setHistory(cleaned);
      renderHistoryItems(cleaned);
    } catch (e) {
      renderHistoryItems(getHistory());
    }
    const active = document.querySelector(".history-filter.active");
    applyHistoryFilter(active ? active.getAttribute("data-filter") : "all");
    const hl = $("historyList");
    if (hl) {
      hl.querySelectorAll("[data-tm-try]").forEach(function (btn) {
        btn.addEventListener("click", function () {
          const t = btn.getAttribute("data-tm-try");
          if ($("productSearch")) $("productSearch").value = t;
          if (typeof searchByName === "function") searchByName(t);
        });
      });
    }
  }

  function applyHistoryFilter(filter) {
    document.querySelectorAll("#historyList .history-item").forEach(function (el) {
      const kind = el.getAttribute("data-kind") || "";
      let show = true;
      if (filter === "matched") show = kind === "matched";
      else if (filter === "unmatched") show = kind === "unmatched";
      el.style.display = show ? "" : "none";
    });
  }

  function deleteHistoryItem(id) {
    if (id === null || id === undefined || id === "") return;
    const list = getHistory();
    var next;
    if (String(id).indexOf("idx:") === 0) {
      var i = Number(String(id).slice(4));
      next = list.filter(function (_item, index) { return index !== i; });
    } else {
      next = list.filter(function (item, index) {
        return String(item.id || ("idx:" + index)) !== String(id);
      });
    }
    setHistory(next);
    displayHistory();
    showToast("Removed from history");
  }

  function clearAllHistory() {
    try {
      localStorage.removeItem(HISTORY_KEY);
    } catch (e) {}
    displayHistory();
    showToast("History cleared");
  }

  /* ---------- Watchlist (Saved products) ---------- */
  function loadWatchlist() {
    try {
      return JSON.parse(localStorage.getItem(WATCH_KEY) || "[]");
    } catch (e) {
      return [];
    }
  }

  function saveWatchlist(items) {
    localStorage.setItem(WATCH_KEY, JSON.stringify((items || []).slice(0, 30)));
  }

  function addToWatchlist(entry) {
    if (!entry || !String(entry.name || "").trim()) {
      showToast("Nothing to save yet — open a product result first");
      return;
    }
    const name = String(entry.name).trim();
    const list = loadWatchlist().filter(function (x) {
      return String(x.name).toLowerCase() !== name.toLowerCase();
    });
    list.unshift({
      name: name,
      brand: entry.brand || "",
      barcode: entry.barcode || "",
      savedAt: new Date().toISOString()
    });
    saveWatchlist(list);
    renderWatchlist();
    showToast("Saved · " + name);
    const section = $("watchlistSection");
    if (section) section.scrollIntoView({ behavior: "smooth", block: "nearest" });
  }

  function removeFromWatchlist(name) {
    saveWatchlist(
      loadWatchlist().filter(function (x) {
        return String(x.name).toLowerCase() !== String(name || "").toLowerCase();
      })
    );
    renderWatchlist();
    showToast("Removed from saved");
  }

  function renderWatchlist() {
    const box = $("watchlistList");
    if (!box) return;
    const list = loadWatchlist();
    if (!list.length) {
      box.innerHTML =
        '<div class="watch-empty">' +
        '<div class="watch-empty-icon">☆</div>' +
        "<strong>No saved products yet</strong>" +
        "<p>After you search or scan, tap <b>Save product</b> on the result. Saved items appear here for quick re-check.</p>" +
        "</div>";
      return;
    }
    box.innerHTML = list
      .map(function (item) {
        return (
          '<div class="watch-card">' +
          '<div class="watch-card-main">' +
          "<strong>" +
          escapeHTML(item.name) +
          "</strong>" +
          "<span>" +
          escapeHTML(item.brand || item.barcode || "Tap to search again") +
          "</span>" +
          "</div>" +
          '<div class="watch-card-actions">' +
          '<button type="button" class="watch-btn watch-btn-primary" data-watch-search="' +
          escapeHTML(item.name) +
          '">Check</button>' +
          '<button type="button" class="watch-btn watch-btn-ghost" data-watch-remove="' +
          escapeHTML(item.name) +
          '">Remove</button>' +
          "</div></div>"
        );
      })
      .join("");
  }

  /* ---------- Share ---------- */
  function shareResultPayload(title, lines) {
    return [title]
      .concat(lines || [])
      .concat(["", "Checked with TrueMark — Scan before you buy.", "https://eddysparkle.github.io/Truemark/"])
      .join("\n");
  }

  async function shareTrueMarkResult(title, lines) {
    const text = shareResultPayload(title, lines);
    try {
      if (navigator.share) {
        await navigator.share({ title: title || "TrueMark", text: text });
        return;
      }
    } catch (e) {
      if (e && e.name === "AbortError") return;
    }
    try {
      await navigator.clipboard.writeText(text);
      showToast("Result copied");
    } catch (e2) {
      prompt("Copy result:", text);
    }
  }

  function whatsAppShareResult(title, lines) {
    window.open(
      "https://wa.me/?text=" + encodeURIComponent(shareResultPayload(title, lines)),
      "_blank",
      "noopener,noreferrer"
    );
  }

  function statusRibbonHtml(kindOrApi) {
    var map = {
      authenticated: { cls: "tm-ribbon-green", title: "GREEN — Verified authentic", sub: "Manufacturer-backed unit authentication succeeded. Still compare the physical pack." },
      regulatory_verified: { cls: "tm-ribbon-green-soft", title: "GREEN — Registration confirmed", sub: "Regulatory registration evidence only — not unit authenticity." },
      information_matched: { cls: "tm-ribbon-blue", title: "BLUE — Product identified", sub: "Catalogue or index match. Does not prove this pack is genuine." },
      catalogue_match: { cls: "tm-ribbon-blue", title: "BLUE — Product identified", sub: "Catalogue or index match. Does not prove this pack is genuine." },
      match: { cls: "tm-ribbon-blue", title: "BLUE — Product identified", sub: "Catalogue or index match. Does not prove this pack is genuine." },
      manufacturer: { cls: "tm-ribbon-blue", title: "BLUE — Product identified", sub: "Manufacturer-listed on TrueMark. Not a unit authenticity certificate." },
      caution: { cls: "tm-ribbon-yellow", title: "YELLOW — Caution", sub: "Incomplete or conflicting signals. Check the physical pack." },
      needs_check: { cls: "tm-ribbon-yellow", title: "YELLOW — Caution", sub: "Further checks required on the pack and official portals." },
      high_risk: { cls: "tm-ribbon-red", title: "RED — High risk", sub: "Serious concern signals (e.g. recall or invalid credentials)." },
      unverified: { cls: "tm-ribbon-grey", title: "GREY — Unverified", sub: "Insufficient information. Missing from a database is not proof of counterfeit." },
      missing: { cls: "tm-ribbon-grey", title: "GREY — Unverified", sub: "Not identified yet. Try label photo, NAFDAC number, or report." },
      auth: { cls: "tm-ribbon-green", title: "GREEN — Verified authentic", sub: "Unit authentication code path." },
      portal: { cls: "tm-ribbon-yellow", title: "YELLOW — Caution", sub: "Complete the check on the official regulator portal." }
    };
    var m = map[kindOrApi] || map.unverified;
    if (kindOrApi && kindOrApi.classification) {
      m = map[kindOrApi.classification] || map[kindOrApi.status] || m;
      if (kindOrApi.classification_label) m = { cls: m.cls, title: kindOrApi.classification_label, sub: kindOrApi.classification_meaning || m.sub };
    }
    return (
      '<div class="tm-status-ribbon ' + m.cls + '" role="status">' +
      "<strong>" + m.title + "</strong><span>" + m.sub + "</span></div>"
    );
  }

  function nextStepActionsHtml(opts) {
    opts = opts || {};
    return (
      '<div class="tm-next-steps">' +
      '<p class="tm-next-title">What you can do next</p>' +
      '<div class="tm-next-grid">' +
      (opts.hideLabel
        ? ""
        : '<button type="button" class="tm-next-btn" data-tm-action="label">Photograph label</button>') +
      (opts.hideScan
        ? ""
        : '<button type="button" class="tm-next-btn" data-tm-action="scan">Scan barcode</button>') +
      '<button type="button" class="tm-next-btn" data-tm-action="nafdac">Enter NAFDAC no.</button>' +
      '<button type="button" class="tm-next-btn" data-tm-action="alerts">Safety links</button>' +
      '<button type="button" class="tm-next-btn" data-tm-action="report">Report pack</button>' +
      "</div></div>"
    );
  }

  function bindNextStepActions(root) {
    const box = root || document;
    box.querySelectorAll("[data-tm-action]").forEach(function (btn) {
      btn.addEventListener("click", function () {
        const a = btn.getAttribute("data-tm-action");
        if (a === "label" && $("labelScanButton")) $("labelScanButton").click();
        else if (a === "scan" && $("startCamera")) $("startCamera").click();
        else if (a === "nafdac") {
          openScanner();
          const input = $("manualNafdacInput");
          if (input) {
            input.focus();
            input.scrollIntoView({ behavior: "smooth", block: "center" });
          }
        } else if (a === "alerts" && typeof loadSafetyAlerts === "function") {
          closeScanner();
          if (typeof window.trueMarkGoToSection === "function") window.trueMarkGoToSection("alerts");
          else loadSafetyAlerts();
        } else if (a === "report" && $("reportNavBtn")) {
          closeScanner();
          $("reportNavBtn").click();
        }
      });
    });
  }

  function resultActionsHtml() {
    return (
      '<div class="share-row">' +
      '<button type="button" class="chip-btn share-result-btn">Share</button>' +
      '<button type="button" class="chip-btn whatsapp-share-btn">WhatsApp</button>' +
      '<button type="button" class="chip-btn save-watch-btn">Save product</button>' +
      "</div>"
    );
  }

  function evidenceTierHtml(opts) {
    opts = opts || {};
    var items = [
      { on: !!opts.catalogue, label: "Catalogue" },
      { on: !!opts.manufacturer, label: "Maker" },
      { on: !!opts.authCode, label: "Pack code" },
      { on: !!opts.regulator || !!opts.regulatory, label: "Regulator" }
    ];
    return (
      '<div class="tm-evidence-strip" aria-label="Evidence layers">' +
      items
        .map(function (t) {
          return (
            '<span class="tm-ev-chip ' +
            (t.on ? "is-on" : "is-off") +
            '">' +
            escapeHTML(t.label) +
            "</span>"
          );
        })
        .join("") +
      "</div>"
    );
  }


  /* ---------- Scanner UI ---------- */
  let html5QrCode = null;
  let cameraRunning = false;

  function openScanner() {
    const modal = $("scannerModal");
    if (!modal) return;
    modal.classList.add("open");
    modal.setAttribute("aria-hidden", "false");
    modal.scrollTop = 0;
    // Keep dialog in the visual viewport (fixes “camera under the page”)
    try {
      modal.scrollIntoView({ block: "start" });
    } catch (e) {}
    var box = modal.querySelector(".scanner-box");
    if (box) {
      box.scrollTop = 0;
    }
  }

  function closeScanner() {
    const modal = $("scannerModal");
    if (!modal) return;
    stopCamera();
    modal.classList.remove("open");
    modal.setAttribute("aria-hidden", "true");
  }

  function stopCamera() {
    var modal = $("scannerModal");
    if (modal) modal.classList.remove("scanning");
    document.querySelectorAll(".scan-ui-collapsed").forEach(function (el) {
      el.classList.remove("scan-ui-collapsed");
    });
    if (html5QrCode && cameraRunning) {
      html5QrCode
        .stop()
        .catch(function () {})
        .finally(function () {
          cameraRunning = false;
        });
    } else {
      cameraRunning = false;
    }
  }

  function addScanAgainButton() {
    const btn = $("scanAgain");
    if (!btn) return;
    btn.onclick = function (e) {
      if (e) {
        e.preventDefault();
        e.stopPropagation();
      }
      const sr = $("scanResult");
      if (sr) {
        sr.hidden = true;
        sr.innerHTML = "";
      }
      if ($("scannerStatus")) {
        $("scannerStatus").textContent = "Choose barcode scanning or photograph the label.";
      }
      // Re-open scanner so the button actually continues the flow
      if (typeof openScanner === "function") {
        openScanner();
      } else {
        const modal = $("scannerModal");
        if (modal) {
          modal.classList.add("open");
          modal.setAttribute("aria-hidden", "false");
        }
      }
      try {
        const box = document.querySelector(".scanner-box");
        if (box) box.scrollIntoView({ block: "start", behavior: "smooth" });
      } catch (err) {}
    };
  }

  /* ---------- Results ---------- */
  function barcodeForDisplay(value, product) {
    var v = String(value || (product && (product.barcode || product.gtin)) || "").trim();
    // Only treat pure digit GTINs/UPCs as barcodes — never a brand or product name
    if (/^\d{8,14}$/.test(v)) return v;
    return "";
  }


  function renderIntelligenceReport(report, options) {
    if (!report) return "";
    options = options || {};
    var compact = options.compact !== false;
    var conf = report.match_confidence || "";
    var steps = (report.recommended_next_steps || []).slice(0, 3);
    var sources = report.information_sources || [];
    // Dedup sources
    var seen = {};
    sources = sources.filter(function (s) {
      var n = (s && (s.name || s.key)) || "";
      if (!n || seen[n]) return false;
      seen[n] = 1;
      return true;
    }).slice(0, 4);

    if (compact) {
      var html = '<div class="tm-result-meta">';
      if (conf && conf !== "none") {
        html +=
          '<span class="tm-meta-pill">Confidence · ' +
          escapeHTML(conf) +
          "</span>";
      }
      if (report.category_hint) {
        html +=
          '<span class="tm-meta-pill muted">Hint · ' +
          escapeHTML(report.category_hint) +
          "</span>";
      }
      html += "</div>";
      if (steps.length) {
        html +=
          '<div class="tm-next-compact"><p class="tm-section-label">Next steps</p><ol>' +
          steps
            .map(function (x) {
              return "<li>" + escapeHTML(x) + "</li>";
            })
            .join("") +
          "</ol></div>";
      }
      if (sources.length) {
        html +=
          '<p class="tm-sources-line"><span>Sources</span> ' +
          sources
            .map(function (s) {
              return escapeHTML(s.name || s.key);
            })
            .join(" · ") +
          "</p>";
      }
      return html;
    }
    return "";
  }

  function displayProduct(product, barcode, sources, options) {
    options = options || {};
    const scanResult = $("scanResult");
    if (!scanResult) return;

    sources = Array.isArray(sources) ? sources : [];
    const seenSrc = {};
    sources = sources.filter(function (s) {
      const n = (s && (s.name || s.key)) || "Source";
      if (seenSrc[n]) return false;
      seenSrc[n] = 1;
      return true;
    });

    let code =
      barcodeForDisplay(barcode) ||
      barcodeForDisplay(product.barcode) ||
      barcodeForDisplay(product.code) ||
      barcodeForDisplay(String(product.id || "").replace(/^off_/i, ""));

    const name = product.product_name || product.name || "Product";
    const brand = product.brands || product.brand || "";
    const category = product.categories || product.category || "";
    const quantity =
      product.quantity ||
      product.strength_or_size ||
      (name.match(/\b\d+\s?(g|kg|ml|l|cl|oz|mg|%)\b/i) || [])[0] ||
      "";
    const image = product.image_url || product.image || "";
    const ingredients = product.ingredients || product.ingredients_text || "";
    const manufacturer = product.manufacturer || product.manufacturing_places || "";
    const countries = product.countries || product.country_of_origin || "";
    const packaging = product.packaging || "";
    const nutriscore = product.nutriscore || product.nutrition_grades || "";
    const sourceUrl = product.source_url || "";
    const report = options.report || options.intelligence_report || null;
    const ribbonPayload = options.apiClassification || options;
    const mfgReg = !!options.manufacturerRegistered;

    const detailRows = [
      ["Brand", brand],
      ["Category", category],
      ["Size", quantity],
      ["Manufacturer", manufacturer],
      ["Origin", countries],
      ["Packaging", packaging],
      ["Nutri-Score", nutriscore ? String(nutriscore).toUpperCase() : ""],
      ["Barcode", code]
    ].filter(function (r) {
      return r[1] && String(r[1]).trim();
    });

    const imageHtml = image
      ? '<div class="tm-card-img"><img src="' +
        escapeHTML(image) +
        '" alt="" loading="lazy" referrerpolicy="no-referrer" onerror="this.parentNode.style.display=\'none\'"></div>'
      : '<div class="tm-card-img tm-card-img-empty" aria-hidden="true">📦</div>';

    const qSearch = encodeURIComponent((brand ? brand + " " : "") + name);

    scanResult.hidden = false;

    // Tier: only true unit-auth gets full VERIFIED
    var isVerified = !!(options.authVerified);
    var badgeTitle = isVerified ? "TRUE MARK VERIFIED" : "TRUE MARK IDENTIFIED";
    var badgeSub = isVerified
      ? "Manufacturer-backed unit check passed. Still compare the physical pack."
      : "Product found in TrueMark catalogue. This identifies the product type — not a guarantee this physical pack is genuine.";
    var badgeColor = isVerified ? "#16a34a" : "#0d9488";

    var originText = countries || "See pack / manufacturer";
    var mfrText = manufacturer || brand || "See pack label";
    var catText = category || "Consumer product";
    var sizeText = quantity || "See pack";

    scanResult.innerHTML =
      '<div class="tm-result-card tm-result-card--premium" style="border-radius:16px;overflow:hidden;background:#fff;box-shadow:0 8px 28px rgba(0,0,0,.08);">' +

        // Hero badge (matches Reels look)
        '<div style="text-align:center;padding:22px 16px 12px;background:linear-gradient(180deg,#ecfdf5 0%,#fff 100%);">' +
          '<div style="width:64px;height:64px;margin:0 auto 10px;border-radius:50%;background:' + badgeColor + ';display:flex;align-items:center;justify-content:center;">' +
            '<span style="color:#fff;font-size:32px;line-height:1;">✓</span>' +
          '</div>' +
          '<div style="font-weight:800;letter-spacing:.04em;color:' + badgeColor + ';font-size:15px;">' + badgeTitle + '</div>' +
          '<p style="margin:8px 12px 0;font-size:13px;color:#475569;line-height:1.4;">' + escapeHTML(badgeSub) + '</p>' +
        '</div>' +

        statusRibbonHtml(ribbonPayload) +

        '<div class="tm-card-top" style="padding:12px 16px 0;display:flex;gap:12px;align-items:flex-start;">' +
          imageHtml +
          '<div class="tm-card-head" style="flex:1;min-width:0;">' +
            '<h3 style="margin:0 0 4px;font-size:18px;line-height:1.25;">' +
            escapeHTML(name) +
            '</h3>' +
            (brand
              ? '<p class="tm-card-brand" style="margin:0;color:#64748b;">' + escapeHTML(brand) + '</p>'
              : '') +
          '</div>' +
        '</div>' +

        // 4 info tiles — labels use nowrap so "Manufacturer" never splits (R on next line)
        '<div style="display:grid;grid-template-columns:1fr 1fr;gap:10px;padding:14px 16px;">' +
          '<div style="background:#f8fafc;border:1px solid #e2e8f0;border-radius:12px;padding:12px;min-width:0;">' +
            '<div style="font-size:11px;font-weight:600;color:#64748b;margin-bottom:6px;white-space:nowrap;">Category</div>' +
            '<div style="font-weight:600;font-size:13px;color:#0f172a;line-height:1.35;overflow-wrap:anywhere;">' + escapeHTML(catText) + '</div>' +
            '<div style="font-size:12px;color:#64748b;margin-top:4px;line-height:1.3;">' + escapeHTML(sizeText) + '</div>' +
          '</div>' +
          '<div style="background:#f8fafc;border:1px solid #e2e8f0;border-radius:12px;padding:12px;min-width:0;">' +
            '<div style="font-size:11px;font-weight:600;color:#64748b;margin-bottom:6px;white-space:nowrap;">Origin</div>' +
            '<div style="font-weight:600;font-size:13px;color:#0f172a;line-height:1.35;overflow-wrap:anywhere;">' + escapeHTML(String(originText).slice(0, 60)) + '</div>' +
          '</div>' +
          '<div style="background:#f8fafc;border:1px solid #e2e8f0;border-radius:12px;padding:12px;min-width:0;grid-column:1 / -1;">' +
            '<div style="font-size:11px;font-weight:600;color:#64748b;margin-bottom:6px;white-space:nowrap;">Manufacturer</div>' +
            '<div style="font-weight:600;font-size:13px;color:#0f172a;line-height:1.4;overflow-wrap:anywhere;">' + escapeHTML(String(mfrText).slice(0, 80)) + '</div>' +
          '</div>' +
          '<div style="background:#f8fafc;border:1px solid #e2e8f0;border-radius:12px;padding:12px;min-width:0;grid-column:1 / -1;">' +
            '<div style="font-size:11px;font-weight:600;color:#64748b;margin-bottom:6px;white-space:nowrap;">Barcode / ID</div>' +
            '<div style="font-weight:600;font-size:13px;color:#0f172a;line-height:1.35;font-variant-numeric:tabular-nums;overflow-wrap:anywhere;">' + escapeHTML(code || "—") + '</div>' +
          '</div>' +
        '</div>' +

        (detailRows.length
          ? '<dl class="tm-spec-list" style="padding:0 16px 8px;">' +
            detailRows
              .map(function (row) {
                return (
                  "<div><dt>" +
                  escapeHTML(row[0]) +
                  "</dt><dd>" +
                  escapeHTML(row[1]) +
                  "</dd></div>"
                );
              })
              .join("") +
            "</dl>"
          : "") +

        (ingredients && String(ingredients).trim()
          ? '<div class="tm-ing-box" style="margin:0 16px 12px;"><span>Ingredients / composition</span><p>' +
            escapeHTML(String(ingredients).slice(0, 280)) +
            (String(ingredients).length > 280 ? "…" : "") +
            "</p></div>"
          : "") +

        '<p class="tm-honest-line" style="margin:0 16px 12px;font-size:12px;color:#64748b;">' +
          (isVerified
            ? "Unit authentication path succeeded. Always compare batch, expiry and print quality on the physical pack."
            : "Catalogue match identifies the product type. It does not authenticate this physical pack.") +
        '</p>' +

        '<div class="tm-link-row" style="padding:0 16px 8px;display:flex;flex-wrap:wrap;gap:10px;">' +
          '<a href="https://registration.nafdac.gov.ng/" target="_blank" rel="noopener noreferrer">NAPAMS</a>' +
          '<a href="https://greenbook.nafdac.gov.ng/" target="_blank" rel="noopener noreferrer">Greenbook</a>' +
          '<a href="https://www.nafdac.gov.ng/" target="_blank" rel="noopener noreferrer">NAFDAC</a>' +
          (sourceUrl
            ? '<a href="' +
              escapeHTML(sourceUrl) +
              '" target="_blank" rel="noopener noreferrer">Catalogue</a>'
            : "") +
        '</div>' +

        '<div class="tm-buy-mini" style="padding:0 16px 12px;display:flex;flex-wrap:wrap;gap:10px;">' +
          '<a target="_blank" rel="noopener noreferrer" href="https://www.jumia.com.ng/catalog/?q=' +
          qSearch +
          '">Jumia</a>' +
          '<a target="_blank" rel="noopener noreferrer" href="https://www.konga.com/search?search=' +
          qSearch +
          '">Konga</a>' +
          '<a target="_blank" rel="noopener noreferrer" href="https://www.google.com/search?tbm=shop&q=' +
          qSearch +
          '">Shop</a>' +
        '</div>' +

        renderIntelligenceReport(report, { compact: true }) +
        resultActionsHtml() +
        '<button id="scanAgain" class="scan-again-button" type="button">Scan another product</button>' +
      '</div>';

    try {
      addScanAgainButton();
    } catch (e) {}
    try {
      if (typeof wireResultActions === "function") wireResultActions(name, code);
    } catch (e) {}
    if ($("scannerStatus")) {
      $("scannerStatus").textContent = "Product information retrieved.";
    }
    try {
      // Name-search paths already log history once in searchByName.
      // Only auto-log here for barcode / auth / direct opens to avoid duplicates.
      if (!options.fromSearch && !options.skipHistory) {
        saveScan(code || name, name, "TrueMark Worker");
      }
    } catch (e) {}
  }

  function showNotFound(query, message) {
    const scanResult = $("scanResult");
    if (!scanResult) return;
    openScanner();
    scanResult.hidden = false;

    const q = escapeHTML(String(query || "this product"));

    scanResult.innerHTML =
      statusRibbonHtml("missing") +
      '<div class="tm-result-card tm-result-card--low tm-notfound">' +
        '<div class="tm-result-body">' +
          '<h3>No exact match for “' + q + '”</h3>' +
          '<p class="tm-result-lead">TrueMark has not indexed this exact name yet. Missing from our catalogue is <strong>not</strong> proof the product is fake.</p>' +

          '<div class="tm-action-stack" style="display:flex;flex-direction:column;gap:10px;margin:16px 0;">' +
            '<a class="tm-primary-btn" href="https://greenbook.nafdac.gov.ng/" target="_blank" rel="noopener" style="display:block;text-align:center;padding:12px;background:#0d6efd;color:#fff;border-radius:8px;text-decoration:none;font-weight:600;">Search NAFDAC Greenbook →</a>' +
            '<a class="tm-secondary-btn" href="https://registration.nafdac.gov.ng/" target="_blank" rel="noopener" style="display:block;text-align:center;padding:12px;background:#f8f9fa;color:#212529;border:1px solid #dee2e6;border-radius:8px;text-decoration:none;font-weight:500;">Open NAPAMS Verify →</a>' +
            '<button type="button" class="tm-secondary-btn" data-tm-action="label" style="padding:12px;border-radius:8px;border:1px solid #dee2e6;background:#fff;cursor:pointer;">Photograph the label</button>' +
            '<button type="button" class="tm-ghost-btn" data-tm-action="report" style="padding:10px;border:none;background:transparent;color:#6c757d;cursor:pointer;">Report this product (helps us grow)</button>' +
          '</div>' +

          '<div class="tm-tips-box" style="background:#f8f9fa;padding:14px;border-radius:8px;margin-top:12px;">' +
            '<p style="margin:0 0 8px;"><strong>What to do with the pack in your hand:</strong></p>' +
            '<ul style="margin:0;padding-left:18px;">' +
              '<li>Find the short NAFDAC Reg. No. (not the long barcode)</li>' +
              '<li>Check manufacturer name, strength, and expiry date</li>' +
              '<li>Compare packaging quality and printing</li>' +
            '</ul>' +
          '</div>' +

          (typeof nextStepActionsHtml === "function" ? nextStepActionsHtml({ hideLabel: true }) : "") +

          '<div class="tm-try-chips" style="margin-top:16px;">' +
            '<p class="tm-next-title">Try a common search</p>' +
            ["Lonart", "Nifecard XL", "Nixoderm", "Minoxidil", "Dettol", "Indomie", "Peak milk"]
              .map(function (t) {
                return (
                  '<button type="button" class="tm-chip" data-tm-try="' +
                  escapeHTML(t) +
                  '">' +
                  escapeHTML(t) +
                  "</button>"
                );
              })
              .join("") +
          "</div>" +

          '<button id="scanAgain" class="scan-again-button" type="button">Close</button>' +
        "</div>" +
      "</div>";

    addScanAgainButton();

    if (typeof bindNextStepActions === "function") {
      bindNextStepActions(scanResult);
    }

    scanResult.querySelectorAll("[data-tm-try]").forEach(function (btn) {
      btn.addEventListener("click", function () {
        const t = btn.getAttribute("data-tm-try");
        if ($("productSearch")) $("productSearch").value = t;
        if (typeof searchByName === "function") searchByName(t);
      });
    });

    saveScan(query, "No catalogue match found", "Search");
  }

  /* ---------- API lookups ---------- */
  async function lookupBarcode(barcode) {
    const scannerStatus = $("scannerStatus");
    if (scannerStatus) scannerStatus.textContent = "Running product intelligence…";
    openScanner();
    try {
      // Prefer universal orchestrator
      let data = null;
      try {
        const idRes = await fetch(API_BASE + "/identify", {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify({ barcode: String(barcode).trim() })
        });
        data = await idRes.json().catch(function () { return null; });
        if (!idRes.ok || !data || data.success === false) data = null;
      } catch (e) {
        data = null;
      }

      if (!data) {
        const res = await fetch(API_BASE + "/verify/barcode", {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify({ barcode: String(barcode).trim() })
        });
        data = await res.json().catch(function () { return {}; });
        if (!res.ok || data.success === false) {
          throw new Error(data.error || data.message || "Lookup failed (" + res.status + ")");
        }
      }

      if (data.status === "not_found" || (!data.product && !(data.possible_matches && data.possible_matches.length))) {
        showNotFound(barcode, data.message);
        return;
      }

      if (!data.product && data.possible_matches && data.possible_matches.length) {
        const scanResult = $("scanResult");
        if (scanResult) {
          scanResult.hidden = false;
          scanResult.innerHTML =
            statusRibbonHtml(data) +
            "<h3>Possible matches</h3>" +
            '<p class="buy-note">' +
            escapeHTML(data.message || "Confirm against the pack.") +
            "</p>" +
            data.possible_matches
              .map(function (p, i) {
                return (
                  '<button type="button" class="search-result-card" data-pm="' +
                  i +
                  '" style="text-align:left;width:100%;padding:12px 14px;border-radius:12px;border:1px solid #e2e8f0;background:#fff;margin:0 0 8px;cursor:pointer;">' +
                  '<strong style="display:block;font-size:0.95rem;line-height:1.35;color:#0f172a;">' +
                  escapeHTML(p.name || "Product") +
                  "</strong>" +
                  '<span style="display:block;margin-top:4px;font-size:0.8rem;line-height:1.35;color:#64748b;white-space:normal;">' +
                  escapeHTML(
                    [p.brand, p.manufacturer].filter(Boolean).join(" · ") ||
                      (p.category || "")
                  ) +
                  (p.score ? " · match " + p.score : "") +
                  "</span></button>"
                );
              })
              .join("") +
            renderIntelligenceReport(data.intelligence_report) +
            '<button id="scanAgain" class="scan-again-button" type="button">Close</button>';
          addScanAgainButton();
          scanResult.querySelectorAll("[data-pm]").forEach(function (btn) {
            btn.addEventListener("click", function () {
              const i = Number(btn.getAttribute("data-pm"));
              const p = data.possible_matches[i];
              if (!p) return;
              displayProduct(
                {
                  product_name: p.name,
                  brands: p.brand,
                  categories: p.category,
                  image_url: p.image_url,
                  barcode: p.barcode
                },
                barcodeForDisplay(p.barcode) || barcode,
                data.sources_checked || [],
                {
                  apiClassification: data,
                  report: data.intelligence_report
                }
              );
            });
          });
        }
        saveScan(barcode, "Possible matches", "TrueMark Intelligence");
        return;
      }

      const p = data.product;
      displayProduct(
        {
          product_name: p.name || p.product_name,
          brands: p.brand || p.brands,
          categories: p.category || p.categories,
          quantity: p.quantity || p.strength_or_size,
          image_url: p.image_url,
          barcode: barcode
        },
        barcode,
        data.sources_checked || data.sources || [],
        {
          manufacturerRegistered: !!(p.confidence === "manufacturer_registered"),
          apiClassification: {
            classification: data.classification,
            classification_label: data.classification_label,
            classification_meaning: data.classification_meaning || data.message
          },
          report: data.intelligence_report
        }
      );
    } catch (e) {
      showNotFound(barcode, e.message || "Product lookup unavailable");
    }
  }

  async function searchByName(query) {
    const q = String(query || "").trim();
    if (!q) {
      showToast("Enter a product name or barcode");
      return;
    }
    if (/^\d{8,14}$/.test(q)) {
      await lookupBarcode(q);
      return;
    }
    openScanner();
    const scanResult = $("scanResult");
    if (scanResult) {
      scanResult.hidden = false;
      scanResult.innerHTML =
        '<div class="tm-skeleton" aria-live="polite" aria-busy="true">' +
        "<p><strong>Running product intelligence…</strong></p>" +
        '<div class="tm-skel-line"></div><div class="tm-skel-line short"></div>' +
        '<p class="buy-note">Internal index + external catalogues</p></div>';
    }
    try {
      // Universal engine first
      let data = null;
      try {
        const idRes = await fetch(API_BASE + "/identify", {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify({ product_name: q, q: q, free_text: q })
        });
        data = await idRes.json().catch(function () { return null; });
        if (!idRes.ok || !data || data.success === false) data = null;
      } catch (e) {
        data = null;
      }

      if (data && data.product) {
        const p = data.product;
        try {
          displayProduct(
            {
              product_name: p.name || p.product_name,
              brands: p.brand || p.brands,
              categories: p.category || data.category_hint,
              quantity: p.quantity || "",
              manufacturer: p.manufacturer || "",
              countries: p.countries || p.country_of_origin || "",
              ingredients: p.ingredients || "",
              packaging: p.packaging || "",
              nutriscore: p.nutriscore || "",
              source_url: p.source_url || "",
              image_url: p.image_url,
              barcode: p.barcode || String(p.id || "").replace(/^off_/i, "")
            },
            barcodeForDisplay(p.barcode) ||
              barcodeForDisplay(String(p.id || "").replace(/^off_/i, "")) ||
              "",
            data.sources_checked || [],
            {
              fromSearch: true,
              manufacturerRegistered: p.confidence === "manufacturer_registered",
              apiClassification: data,
              report: data.intelligence_report
            }
          );
        } catch (paintErr) {
          console.error("TrueMark displayProduct", paintErr);
        }
        try {
          saveScan(q, p.name || q, "Name search");
        } catch (e) {}
        return;
      }

      if (data && data.possible_matches && data.possible_matches.length) {
        if (scanResult) {
          scanResult.innerHTML =
            statusRibbonHtml(data) +
            "<h3>Possible matches</h3>" +
            data.possible_matches
              .map(function (p, i) {
                return (
                  '<button type="button" class="search-result-card" data-search-i="' +
                  i +
                  '" style="text-align:left;width:100%;padding:12px 14px;border-radius:12px;border:1px solid #e2e8f0;background:#fff;margin:0 0 8px;cursor:pointer;">' +
                  '<strong style="display:block;font-size:0.95rem;line-height:1.35;color:#0f172a;">' +
                  escapeHTML(p.name || "Product") +
                  "</strong>" +
                  '<span style="display:block;margin-top:4px;font-size:0.8rem;line-height:1.35;color:#64748b;white-space:normal;">' +
                  escapeHTML(
                    [p.brand, p.manufacturer].filter(Boolean).join(" · ") ||
                      (p.category || "")
                  ) +
                  "</span></button>"
                );
              })
              .join("") +
            renderIntelligenceReport(data.intelligence_report) +
            '<button id="scanAgain" class="scan-again-button" type="button">Close</button>';
          addScanAgainButton();
          const products = data.possible_matches;
          scanResult.querySelectorAll("[data-search-i]").forEach(function (btn) {
            btn.addEventListener("click", function () {
              const i = Number(btn.getAttribute("data-search-i"));
              const p = products[i];
              if (!p) return;
              displayProduct(
                {
                  product_name: p.name,
                  brands: p.brand,
                  categories: p.category,
                  image_url: p.image_url,
                  barcode: p.barcode
                },
                barcodeForDisplay(p.barcode) || "",
                data.sources_checked || [],
                { fromSearch: true, apiClassification: data, report: data.intelligence_report }
              );
            });
          });
        }
        saveScan(q, q, "Name search");
        return;
      }

      // Fallback legacy search
      const res = await fetch(
        API_BASE + "/products/search?q=" + encodeURIComponent(q) + "&limit=12"
      );
      const legacy = await res.json().catch(function () { return {}; });
      const products = (legacy && legacy.products) || [];
      if (!products.length) {
        showNotFound(q, (data && data.message) || legacy.message);
        return;
      }
      if (products.length === 1) {
        const p = products[0];
        displayProduct(
          {
            product_name: p.name || p.product_name,
            brands: p.brand || p.brands,
            categories: p.category,
            image_url: p.image_url,
            barcode: p.barcode
          },
          barcodeForDisplay(p.barcode) || "",
          legacy.sources || [{ name: "TrueMark search" }],
          {
            fromSearch: true,
            manufacturerRegistered: p.confidence === "manufacturer_registered",
            report: data && data.intelligence_report
          }
        );
        try { saveScan(q, p.name || q, "Name search"); } catch (e) {}
        return;
      }
      if (scanResult) {
        scanResult.innerHTML =
          "<h3>Search results</h3><p class=\"buy-note\">Tap a product to open details.</p>" +
          products
            .map(function (p, i) {
              return (
                '<button type="button" class="search-result-card" data-search-i="' +
                i +
                '" style="text-align:left;width:100%;padding:12px 14px;border-radius:12px;border:1px solid #e2e8f0;background:#fff;margin:0 0 8px;cursor:pointer;">' +
                '<strong style="display:block;font-size:0.95rem;line-height:1.35;color:#0f172a;">' +
                escapeHTML(p.name || p.product_name || "Product") +
                "</strong>" +
                '<span style="display:block;margin-top:4px;font-size:0.8rem;line-height:1.35;color:#64748b;white-space:normal;">' +
                escapeHTML(
                  [p.brand, p.manufacturer].filter(Boolean).join(" · ") ||
                    (p.category || "")
                ) +
                "</span></button>"
              );
            })
            .join("") +
          '<button id="scanAgain" class="scan-again-button" type="button">Close</button>';
        addScanAgainButton();
        scanResult.querySelectorAll("[data-search-i]").forEach(function (btn) {
          btn.addEventListener("click", function () {
            const i = Number(btn.getAttribute("data-search-i"));
            const p = products[i];
            if (!p) return;
            displayProduct(
              {
                product_name: p.name || p.product_name,
                brands: p.brand,
                categories: p.category,
                image_url: p.image_url,
                barcode: p.barcode
              },
              barcodeForDisplay(p.barcode) || "",
              [{ name: "TrueMark search" }],
              { fromSearch: true, manufacturerRegistered: p.confidence === "manufacturer_registered" }
            );
          });
        });
      }
      saveScan(q, q, "Name search");
    } catch (e) {
      showNotFound(q, e.message || "Search unavailable");
    }
  }

  /* ---------- Auth code ---------- */
  async function verifyAuthCodeConsumer(rawCode) {
    const code = String(rawCode || "").trim();
    if (!code) {
      showToast("Enter an authentication code");
      return;
    }
    openScanner();
    const scanResult = $("scanResult");
    const homeResult = $("authCodeResult");
    if (scanResult) {
      scanResult.hidden = false;
      scanResult.innerHTML = "<p>Checking authentication code…</p>";
    }
    try {
      const res = await fetch(API_BASE + "/verify/auth-code", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ code: code })
      });
      const data = await res.json().catch(function () {
        return {};
      });
      const title = data.title || "Authentication code check";
      const message = data.message || data.error || "No detail returned.";
      const status = String(data.status || data.classification || "").toLowerCase();
      let tone = "is-warn";
      if (status === "authenticated") tone = "is-ok";
      if (status === "high_risk") tone = "is-bad";
      const html =
        "<strong>" +
        escapeHTML(title) +
        "</strong><p>" +
        escapeHTML(message) +
        "</p>" +
        '<p class="buy-note">Manufacturer code check only — not a NAFDAC registration check.</p>';
      if (homeResult) {
        homeResult.hidden = false;
        homeResult.className = "auth-code-result " + tone;
        homeResult.innerHTML = html;
      }
      if (scanResult) {
        scanResult.innerHTML =
          '<div class="auth-code-result ' +
          tone +
          '">' +
          html +
          "</div>" +
          resultActionsHtml() +
          '<button id="scanAgain" class="scan-again-button" type="button">Done</button>';
        addScanAgainButton();
      }
      saveScan(code, title, "Auth code");
    } catch (e) {
      showToast(e.message || "Could not verify code");
    }
  }

  /* ---------- Label / AI ---------- */
  async function runTesseractFallback(dataUrl) {
    if (typeof Tesseract === "undefined" || !Tesseract.recognize) {
      return null;
    }
    try {
      const result = await Tesseract.recognize(dataUrl, "eng", {
        logger: function () {}
      });
      const text = (result && result.data && result.data.text) || "";
      const lines = text.split(/\n/).map(function (l) { return l.trim(); }).filter(Boolean);
      const joined = lines.join(" ");
      const nafdacMatch = joined.match(/\b([A-Z]?\d{1,3}-\d{2,6})\b/i);
      const barcodeMatch = joined.replace(/\s/g, "").match(/\b(\d{8,14})\b/);
      return {
        product_name: lines[0] || "",
        brand: lines[1] || "",
        notes: joined.slice(0, 500),
        nafdac_number: nafdacMatch ? nafdacMatch[1] : "",
        barcode: barcodeMatch ? barcodeMatch[1] : "",
        confidence: "low",
        source: "tesseract_ocr"
      };
    } catch (e) {
      return null;
    }
  }

  async function recognizeLabelFiles(files) {
    if (!files || !files.length) return;
    openScanner();
    const scanResult = $("scanResult");
    if (scanResult) {
      scanResult.hidden = false;
      scanResult.innerHTML = "<p>Identifying product from photo…</p>";
    }
    try {
      const file = files[0];
      const dataUrl = await new Promise(function (resolve, reject) {
        const reader = new FileReader();
        reader.onload = function () {
          resolve(reader.result);
        };
        reader.onerror = reject;
        reader.readAsDataURL(file);
      });

      // Stage 2: unified identify (vision + catalogue search)
      let data = null;
      try {
        const res = await fetch(API_BASE + "/identify", {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify({ image: dataUrl })
        });
        data = await res.json().catch(function () { return {}; });
        if (!res.ok || !data.success) data = null;
      } catch (e1) {
        data = null;
      }

      // Fallback: /recognize only
      if (!data) {
        const res2 = await fetch(API_BASE + "/recognize", {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify({ image: dataUrl })
        });
        data = await res2.json().catch(function () { return {}; });
        if (!res2.ok || !data.success) {
          // Tesseract client OCR last resort
          const tess = await runTesseractFallback(dataUrl);
          if (tess && (tess.product_name || tess.nafdac_number || tess.barcode)) {
            data = {
              success: true,
              extracted_from_image: tess,
              product: null,
              possible_matches: [],
              identification_confidence: "low",
              message: "On-device OCR extracted text only. Confirm against the pack."
            };
            if (tess.product_name || tess.brand) {
              try {
                const qs = encodeURIComponent(tess.product_name || tess.brand);
                const sr = await fetch(API_BASE + "/products/search?q=" + qs + "&limit=8");
                const sd = await sr.json().catch(function () { return {}; });
                if (sd.products && sd.products.length) {
                  data.possible_matches = sd.products;
                  data.product = sd.products[0];
                }
              } catch (e3) {}
            }
          } else {
            throw new Error((data && data.error) || "Recognition unavailable");
          }
        } else {
          // normalize recognize response into identify-like shape
          data.extracted_from_image = data.product;
          data.possible_matches = data.catalogue_matches || [];
          if (data.matched_product) data.product = data.matched_product;
        }
      }

      const extracted = data.extracted_from_image || data.product || {};
      const match = data.product || (data.possible_matches && data.possible_matches[0]);
      const conf = data.identification_confidence || extracted.confidence || "low";

      if (match && match.name) {
        displayProduct(
          {
            product_name: match.name,
            brands: match.brand,
            categories: match.category,
            quantity: match.quantity || "",
            barcode: match.barcode || extracted.barcode || ""
          },
          match.barcode || extracted.barcode || "Label photo",
          [{ name: "TrueMark multi-method identify" }],
          { fromSearch: true }
        );
      } else {
        displayProduct(
          {
            product_name: extracted.product_name || "Label text extracted",
            brands: extracted.brand,
            categories: extracted.category,
            quantity: extracted.strength_or_size || "",
            barcode: extracted.barcode
          },
          extracted.barcode || "Label photo",
          [{ name: "Label extraction (no strong catalogue match)" }],
          { fromSearch: false }
        );
      }

      if (scanResult) {
        let extra = '<p class="buy-note">Identification confidence: <strong>' + escapeHTML(String(conf)) + "</strong></p>";
        if (extracted.nafdac_number) {
          extra +=
            '<p class="buy-note">Possible NAFDAC on label: <strong>' +
            escapeHTML(extracted.nafdac_number) +
            "</strong> — verify on NAPAMS.</p>";
        }
        if (data.possible_matches && data.possible_matches.length > 1) {
          extra += '<p class="buy-note">Other possible matches: ' +
            data.possible_matches.slice(1, 4).map(function (m) {
              return escapeHTML(m.name || "");
            }).join(", ") + "</p>";
        }
        if (data.message) {
          extra += '<p class="buy-note">' + escapeHTML(data.message) + "</p>";
        }
        scanResult.innerHTML += extra;
      }
      saveScan(
        extracted.barcode || extracted.product_name || "Label photo",
        (match && match.name) || extracted.product_name || "Label scan",
        "Multi-method identify"
      );
    } catch (e) {
      if (scanResult) {
        scanResult.innerHTML =
          "<h3>Label analysis unavailable</h3><p>" +
          escapeHTML(e.message || "") +
          '</p><p class="buy-note">Try better lighting, or search by product name.</p>' +
          '<button id="scanAgain" class="scan-again-button" type="button">Try again</button>';
        addScanAgainButton();
      }
    }
  }

  /* ---------- Camera barcode ---------- */
  async function startBarcodeCamera() {
    const status = $("scannerStatus");
    const modal = $("scannerModal");
    const reader = $("reader");

    if (typeof Html5Qrcode === "undefined") {
      if (status) status.textContent = "Barcode library not loaded. Use search or label photo.";
      return;
    }

    // Bring scanner to top of viewport and focus the camera area
    if (modal) {
      modal.classList.add("open", "scanning");
      modal.setAttribute("aria-hidden", "false");
      modal.scrollTop = 0;
    }

    // Collapse forms so the camera is not buried under the page
    document.querySelectorAll(".scanner-box .manual-nafdac, .scanner-box .scanner-description, .scanner-box .scan-options").forEach(function (el) {
      el.classList.add("scan-ui-collapsed");
    });

    if (reader) {
      reader.scrollIntoView({ behavior: "smooth", block: "start" });
    }

    try {
      if (cameraRunning && html5QrCode) {
        if (status) status.textContent = "Point at a barcode — hold steady";
        if (reader) reader.scrollIntoView({ behavior: "smooth", block: "center" });
        return;
      }

      if (!html5QrCode) html5QrCode = new Html5Qrcode("reader");
      if (status) status.textContent = "Opening camera…";

      var w = Math.min(window.innerWidth || 320, 420);
      var boxW = Math.max(220, Math.floor(w * 0.72));
      var boxH = Math.max(120, Math.floor(boxW * 0.55));

      await html5QrCode.start(
        { facingMode: { exact: "environment" } },
        {
          fps: 18,
          qrbox: function (viewW, viewH) {
            var qw = Math.floor(Math.min(viewW * 0.85, 320));
            var qh = Math.floor(Math.min(viewH * 0.45, 180));
            return { width: Math.max(200, qw), height: Math.max(100, qh) };
          },
          aspectRatio: 1.333,
          disableFlip: false
        },
        function (decoded) {
          lookupBarcode(decoded);
          stopCamera();
        },
        function () {}
      );
      cameraRunning = true;
      if (status) status.textContent = "Point at the barcode — fill the frame, hold steady";
      // After video mounts, pin camera into view
      setTimeout(function () {
        if (reader) reader.scrollIntoView({ behavior: "smooth", block: "center" });
        if (modal) modal.scrollTop = 0;
      }, 350);
    } catch (e1) {
      // Fallback without exact environment constraint (some phones reject exact)
      try {
        if (!html5QrCode) html5QrCode = new Html5Qrcode("reader");
        await html5QrCode.start(
          { facingMode: "environment" },
          {
            fps: 16,
            qrbox: { width: 260, height: 140 },
            aspectRatio: 1.333
          },
          function (decoded) {
            lookupBarcode(decoded);
            stopCamera();
          },
          function () {}
        );
        cameraRunning = true;
        if (status) status.textContent = "Point at the barcode — fill the frame, hold steady";
        setTimeout(function () {
          if (reader) reader.scrollIntoView({ behavior: "smooth", block: "center" });
        }, 350);
      } catch (e) {
        var msg = e && e.message ? String(e.message) : "";
        if (modal) modal.classList.remove("scanning");
        document.querySelectorAll(".scan-ui-collapsed").forEach(function (el) {
          el.classList.remove("scan-ui-collapsed");
        });
        if (status) {
          status.textContent =
            /Permission|NotAllowed|NotSupported/i.test(msg)
              ? "Camera permission denied. Allow camera for this site, or use label photo / search."
              : "Camera unavailable — use Photograph product label or search by name.";
        }
        if (typeof showToast === "function") showToast("Camera could not start");
      }
    }
  }


  /* ---------- Alerts ---------- */
  async function loadSafetyAlerts() {
    const panel = $("alertsPanel");
    if (!panel) return;

    // Toggle if already open with content
    if (!panel.hidden && panel.classList.contains("is-open") && panel.dataset.loaded === "1") {
      panel.classList.remove("is-open");
      panel.hidden = true;
      panel.dataset.loaded = "0";
      return;
    }

    panel.hidden = false;
    panel.classList.add("is-open");
    panel.innerHTML = '<div class="alerts-shell open"><p class="buy-note" style="color:#cfe8dc">Loading safety resources…</p></div>';

    const fallbackHtml =
      '<div class="alerts-shell open">' +
      '<p class="alerts-heading">Official safety resources</p>' +
      '<a class="alert-link-card" href="https://www.nafdac.gov.ng/" target="_blank" rel="noopener noreferrer">' +
      "<strong>NAFDAC (Nigeria)</strong><span>Product registration, recalls and public alerts →</span></a>" +
      '<a class="alert-link-card" href="https://registration.nafdac.gov.ng/" target="_blank" rel="noopener noreferrer">' +
      "<strong>NAPAMS</strong><span>Verify NAFDAC registration numbers →</span></a>" +
      '<a class="alert-link-card" href="https://www.fda.gov/safety/recalls-market-withdrawals-safety-alerts" target="_blank" rel="noopener noreferrer">' +
      "<strong>US FDA</strong><span>Recalls, market withdrawals and safety alerts →</span></a>" +
      '<a class="alert-link-card" href="https://www.fda.gov/drugs/drug-safety-and-availability" target="_blank" rel="noopener noreferrer">' +
      "<strong>FDA Drug Safety</strong><span>Drug safety communications →</span></a>" +
      '<a class="alert-link-card" href="https://www.gov.uk/drug-device-alerts" target="_blank" rel="noopener noreferrer">' +
      "<strong>UK MHRA</strong><span>Drug and device alerts →</span></a>" +
      '<a class="alert-link-card" href="https://www.who.int/teams/regulation-prequalification/incidents-and-SF" target="_blank" rel="noopener noreferrer">' +
      "<strong>WHO</strong><span>Substandard and falsified medical products →</span></a>" +
      "</div>";

    try {
      const res = await fetch(API_BASE + "/alerts");
      const data = await res.json().catch(function () {
        return {};
      });
      const items = []
        .concat(data.alerts || [])
        .concat(data.nafdac_alerts || [])
        .concat(data.fda_recalls || [])
        .concat(data.recalls || []);
      if (items.length) {
        panel.innerHTML =
          '<div class="alerts-shell open"><p class="alerts-heading">Latest notices</p>' +
          items
            .slice(0, 6)
            .map(function (a) {
              return (
                '<article class="alert-item"><strong>' +
                escapeHTML(a.title || a.product_name || a.source || "Alert") +
                "</strong><p>" +
                escapeHTML(a.summary || a.description || a.reason || a.message || "") +
                "</p></article>"
              );
            })
            .join("") +
          '<p class="alerts-heading" style="margin-top:14px">Official channels</p>' +
          fallbackHtml.replace('<div class="alerts-shell open">', "").replace("</div>", "") +
          "</div>";
      } else {
        panel.innerHTML = fallbackHtml;
      }
    } catch (e) {
      panel.innerHTML = fallbackHtml;
    }
    panel.dataset.loaded = "1";
    panel.classList.add("is-open");
    panel.hidden = false;
    // Force paint for animated panel
    requestAnimationFrame(function () {
      panel.classList.add("is-open");
      panel.scrollIntoView({ behavior: "smooth", block: "nearest" });
    });
  }

  /* ---------- Collect result lines for share ---------- */
  function linesFromResultBox() {
    const box = $("scanResult") || $("authCodeResult");
    const lines = [];
    if (box) {
      box.querySelectorAll(".product-details p, .auth-card-lead, .auth-code-result p").forEach(function (p) {
        const t = (p.textContent || "").trim();
        if (t) lines.push(t);
      });
    }
    return lines.slice(0, 8);
  }

  function nameFromResultBox() {
    const box = $("scanResult");
    if (!box) return "";
    let name = "";
    let brand = "";
    let barcode = "";
    box.querySelectorAll(".product-details p").forEach(function (p) {
      const t = (p.textContent || "").trim();
      if (/^Product:/i.test(t)) name = t.replace(/^Product:\s*/i, "");
      if (/^Brand:/i.test(t)) brand = t.replace(/^Brand:\s*/i, "");
      if (/^Barcode:/i.test(t)) barcode = t.replace(/^Barcode:\s*/i, "");
    });
    return { name: name, brand: brand, barcode: barcode };
  }

  /* ---------- Boot ---------- */
  

  /* ========== Notifications (safety + optional reminders) ========== */
  var TM_NOTIF_KEY = "truemark_notif_prefs_v1";
  var TM_NOTIF_LAST = "truemark_notif_last_v1";
  var TM_SAFETY_SEEN = "truemark_safety_seen_v1";

  function getNotifPrefs() {
    try {
      return Object.assign(
        { safety: true, reminder: "3x", enabled: true },
        JSON.parse(localStorage.getItem(TM_NOTIF_KEY) || "{}")
      );
    } catch (e) {
      return { safety: true, reminder: "3x", enabled: true };
    }
  }

  function setNotifPrefs(p) {
    localStorage.setItem(TM_NOTIF_KEY, JSON.stringify(p));
  }

  function notifSupported() {
    return typeof window !== "undefined" && "Notification" in window && "serviceWorker" in navigator;
  }

  async function ensureNotifPermission() {
    if (!notifSupported()) return "unsupported";
    if (Notification.permission === "granted") return "granted";
    if (Notification.permission === "denied") return "denied";
    try {
      return await Notification.requestPermission();
    } catch (e) {
      return "denied";
    }
  }

  async function showLocalNotification(title, body, tag, url) {
    if (!notifSupported() || Notification.permission !== "granted") return false;
    try {
      const reg = await navigator.serviceWorker.ready;
      if (reg && reg.active) {
        reg.active.postMessage({
          type: "SHOW_NOTIFICATION",
          title: title,
          body: body,
          tag: tag || "truemark-local",
          url: url || "./"
        });
        return true;
      }
    } catch (e) {}
    try {
      new Notification(title, { body: body, icon: "./icon-192.png", tag: tag || "truemark-local" });
      return true;
    } catch (e2) {
      return false;
    }
  }

  async function syncPushSubscription(prefs) {
    if (!notifSupported() || Notification.permission !== "granted") return;
    try {
      const reg = await navigator.serviceWorker.ready;
      var sub = await reg.pushManager.getSubscription();
      var vapidRes = await fetch(API_BASE + "/push/vapid-public-key").catch(function () { return null; });
      var vapidJson = vapidRes && vapidRes.ok ? await vapidRes.json() : null;
      var publicKey = vapidJson && vapidJson.publicKey;

      if (publicKey && !sub) {
        try {
          sub = await reg.pushManager.subscribe({
            userVisibleOnly: true,
            applicationServerKey: urlBase64ToUint8Array(publicKey)
          });
        } catch (e) {
          console.warn("TrueMark push subscribe:", e);
        }
      }

      if (sub) {
        await fetch(API_BASE + "/push/subscribe", {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify({
            subscription: sub.toJSON(),
            preferences: prefs,
            platform: navigator.userAgent || ""
          })
        }).catch(function () {});
      } else {
        // Still save preferences without endpoint (local reminders only)
        await fetch(API_BASE + "/push/preferences", {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify({ preferences: prefs, local_only: true })
        }).catch(function () {});
      }
    } catch (e) {
      console.warn("TrueMark notif sync:", e);
    }
  }

  function urlBase64ToUint8Array(base64String) {
    var padding = "=".repeat((4 - (base64String.length % 4)) % 4);
    var base64 = (base64String + padding).replace(/-/g, "+").replace(/_/g, "/");
    var rawData = atob(base64);
    var outputArray = new Uint8Array(rawData.length);
    for (var i = 0; i < rawData.length; ++i) outputArray[i] = rawData.charCodeAt(i);
    return outputArray;
  }

  function reminderDue(prefs) {
    if (!prefs || prefs.reminder === "off") return false;
    var last = 0;
    try { last = Number(localStorage.getItem(TM_NOTIF_LAST) || 0); } catch (e) {}
    var elapsed = Date.now() - last;
    if (prefs.reminder === "daily") return elapsed > 20 * 60 * 60 * 1000; // ~20h
    if (prefs.reminder === "3x") return elapsed > 2.2 * 24 * 60 * 60 * 1000; // ~2.2 days
    return false;
  }

  async function runNotifOnLaunch() {
    var prefs = getNotifPrefs();
    if (!prefs.enabled || Notification.permission !== "granted") return;

    if (prefs.reminder !== "off" && reminderDue(prefs)) {
      var ok = await showLocalNotification(
        "TrueMark",
        "Scan before you buy — check a product in a few seconds.",
        "truemark-reminder",
        "./#scan"
      );
      if (ok) {
        try { localStorage.setItem(TM_NOTIF_LAST, String(Date.now())); } catch (e) {}
      }
    }

    if (prefs.safety) {
      try {
        var res = await fetch(API_BASE + "/alerts");
        var data = await res.json();
        var items = []
          .concat((data && data.alerts) || [])
          .concat((data && data.nafdac_alerts) || []);
        if (items.length) {
          var top = items[0];
          var id = String((top && (top.id || top.title || top.headline)) || "");
          var seen = "";
          try { seen = localStorage.getItem(TM_SAFETY_SEEN) || ""; } catch (e) {}
          if (id && id !== seen) {
            await showLocalNotification(
              "TrueMark safety",
              String(top.title || top.headline || "New safety resource available").slice(0, 120),
              "truemark-safety",
              "./#alerts"
            );
            try { localStorage.setItem(TM_SAFETY_SEEN, id); } catch (e2) {}
          }
        }
      } catch (e3) {}
    }
  }

  function closeDrawerFully() {
    var drawer = $("sideDrawer");
    var dback = $("drawerBackdrop");
    var toggle = $("menuToggle");
    if (drawer) {
      drawer.classList.remove("open");
      drawer.setAttribute("aria-hidden", "true");
    }
    if (dback) {
      dback.classList.remove("open");
      dback.hidden = true;
    }
    document.body.classList.remove("drawer-open");
    if (toggle) {
      toggle.classList.remove("is-open");
      toggle.setAttribute("aria-expanded", "false");
      toggle.setAttribute("aria-label", "Open menu");
    }
    if (typeof window.closeTrueMarkDrawer === "function") {
      try { window.closeTrueMarkDrawer(); } catch (e) {}
    }
  }

  function closeNotifSheet() {
    var sheet = $("notifSheet");
    var back = $("notifSheetBackdrop");
    if (sheet) sheet.classList.remove("open");
    if (back) back.classList.remove("open");
    document.body.classList.remove("notif-sheet-open");

    // Always hide the hamburger / drawer when preferences are closed
    closeDrawerFully();

    setTimeout(function () {
      if (sheet && !sheet.classList.contains("open")) {
        sheet.hidden = true;
        sheet.setAttribute("aria-hidden", "true");
      }
      if (back && !back.classList.contains("open")) {
        back.hidden = true;
      }
    }, 280);
  }

  function applyNotifSheetToUI() {
    var prefs = getNotifPrefs();
    var master = $("notifToggleMaster");
    var safety = $("notifToggleSafety");
    var reminder = $("notifToggleReminder");
    var status = $("notifSheetStatus");
    var on = prefs.enabled !== false;
    if (master) master.checked = on && (notifSupported() ? Notification.permission !== "denied" : true);
    if (safety) {
      safety.checked = !!prefs.safety && on;
      safety.disabled = !on;
    }
    if (reminder) {
      reminder.checked = prefs.reminder !== "off" && on;
      reminder.disabled = !on;
    }
    if (status) {
      if (!notifSupported()) status.textContent = "Notifications are not supported in this browser.";
      else if (Notification.permission === "denied") status.textContent = "Blocked in browser settings. Enable TrueMark notifications in your phone settings to use these switches.";
      else if (Notification.permission === "granted") status.textContent = on ? "Notifications are on for this device." : "Notifications are off on this device.";
      else status.textContent = "Allow notifications when your browser asks, so these switches can work.";
    }
  }

  async function saveNotifFromSheet() {
    var masterOn = !!( $("notifToggleMaster") && $("notifToggleMaster").checked );
    var safetyOn = !!( $("notifToggleSafety") && $("notifToggleSafety").checked );
    var reminderOn = !!( $("notifToggleReminder") && $("notifToggleReminder").checked );

    if (masterOn && notifSupported() && Notification.permission !== "granted") {
      var perm = await ensureNotifPermission();
      if (perm !== "granted") {
        masterOn = false;
        if ($("notifToggleMaster")) $("notifToggleMaster").checked = false;
      }
    }

    var next = {
      enabled: masterOn,
      safety: masterOn && safetyOn,
      reminder: masterOn && reminderOn ? "3x" : "off"
    };
    setNotifPrefs(next);
    if (masterOn && Notification.permission === "granted") {
      await syncPushSubscription(next);
    }
    applyNotifSheetToUI();
    if (typeof showToast === "function") {
      showToast(masterOn ? "Notifications updated" : "Notifications turned off");
    }
  }

  function openNotifPreferences() {
    var sheet = $("notifSheet");
    var back = $("notifSheetBackdrop");

    // Close side drawer fully so hamburger does not stay in open state
    try {
      closeDrawerFully();
    } catch (e) {}

    applyNotifSheetToUI();

    function wireOnce() {
      ["notifToggleMaster", "notifToggleSafety", "notifToggleReminder"].forEach(function (id) {
        var el = $(id);
        if (el && !el._tmBound) {
          el._tmBound = true;
          el.addEventListener("change", function () {
            if (id === "notifToggleMaster" && el.checked === false) {
              if ($("notifToggleSafety")) $("notifToggleSafety").checked = false;
              if ($("notifToggleReminder")) $("notifToggleReminder").checked = false;
            }
            saveNotifFromSheet();
          });
        }
      });
      var done = $("notifSheetDone");
      if (done && !done._tmBound) {
        done._tmBound = true;
        done.addEventListener("click", function (ev) {
          ev.preventDefault();
          closeNotifSheet();
        });
      }
      if (back && !back._tmBound) {
        back._tmBound = true;
        back.addEventListener("click", function (ev) {
          // Only close when sheet is already visible (avoid flash-close)
          if (sheet && sheet.classList.contains("open")) closeNotifSheet();
        });
      }
    }

    wireOnce();

    // Show both in the same paint: unhide without .open, then rAF add .open together
    if (back) {
      back.hidden = false;
      back.classList.remove("open");
    }
    if (sheet) {
      sheet.hidden = false;
      sheet.setAttribute("aria-hidden", "false");
      sheet.classList.remove("open");
    }

    document.body.classList.add("notif-sheet-open");
    requestAnimationFrame(function () {
      requestAnimationFrame(function () {
        if (back) back.classList.add("open");
        if (sheet) sheet.classList.add("open");
      });
    });
  }

  function initNotifications() {
    // Automatic for all users until they opt out (drawer → Notification preferences)
    var prefs = getNotifPrefs();
    if (!prefs || prefs.enabled === undefined) {
      prefs = { safety: true, reminder: "3x", enabled: true };
      setNotifPrefs(prefs);
    }
    // Soft-request permission once (browsers only show prompt after a gesture on some platforms —
    // we still try; first scan/open often counts after user interaction)
    var askedKey = "truemark_notif_asked_v1";
    var alreadyAsked = false;
    try { alreadyAsked = localStorage.getItem(askedKey) === "1"; } catch (e) {}

    function go() {
      if (!notifSupported()) return;
      if (Notification.permission === "granted") {
        var p = getNotifPrefs();
        if (p.enabled !== false) {
          p.enabled = true;
          if (!p.reminder || p.reminder === "off") p.reminder = "3x";
          if (p.safety === undefined) p.safety = true;
          setNotifPrefs(p);
          syncPushSubscription(p);
        }
        runNotifOnLaunch();
        return;
      }
      if (Notification.permission === "denied") return;
      // Request automatically the first time
      if (!alreadyAsked || getNotifPrefs().enabled !== false) {
        ensureNotifPermission().then(function (permission) {
          try { localStorage.setItem(askedKey, "1"); } catch (e2) {}
          if (permission === "granted") {
            var next = { enabled: true, safety: true, reminder: "3x" };
            setNotifPrefs(next);
            syncPushSubscription(next);
            showLocalNotification(
              "TrueMark",
              "You will get product safety notices and light shopping reminders. Turn off anytime in the menu.",
              "truemark-welcome",
              "./"
            );
            setTimeout(runNotifOnLaunch, 1000);
          } else {
            // User blocked or dismissed — stay quiet
            var soft = getNotifPrefs();
            soft.enabled = false;
            setNotifPrefs(soft);
          }
        });
      }
    }

    // After splash / first paint; also bind drawer control
    setTimeout(go, 1800);
    setTimeout(function () {
      var btn = document.getElementById("drawerNotif");
      if (btn && !btn._tmBound) {
        btn._tmBound = true;
        btn.addEventListener("click", function (ev) {
          ev.preventDefault();
          ev.stopPropagation();
          // Close drawer immediately, open sheet next frame (no empty blur)
          var drawer = document.getElementById("sideDrawer");
          var dback = document.getElementById("drawerBackdrop");
          if (drawer) {
            drawer.classList.remove("open");
            drawer.setAttribute("aria-hidden", "true");
          }
          if (dback) {
            dback.hidden = true;
            dback.classList.remove("open");
          }
          document.body.classList.remove("drawer-open");
          var toggle = document.getElementById("menuToggle");
          if (toggle) toggle.setAttribute("aria-expanded", "false");
          setTimeout(function () {
            openNotifPreferences();
          }, 60);
        });
      }
    }, 800);
  }

  document.addEventListener("DOMContentLoaded", function () {
    try { displayHistory(); } catch (err) { console.warn("displayHistory", err); }
    try { renderWatchlist(); } catch (err) { console.warn("renderWatchlist", err); }
    try { initNotifications(); } catch (err) { console.warn("initNotifications", err); }

    const searchForm = $("searchForm");
    if (searchForm) {
      searchForm.addEventListener("submit", function (e) {
        e.preventDefault();
        searchByName(($("productSearch") && $("productSearch").value) || "");
      });
    }

    const scanButton = $("scanButton");
    const navScan = $("navScan");
    if (scanButton) scanButton.addEventListener("click", openScanner);
    if (navScan) navScan.addEventListener("click", function () {
      document.querySelectorAll(".nav-item[data-target]").forEach(function (b) {
        b.classList.remove("active");
      });
      navScan.classList.add("active");
      openScanner();
    });
    if ($("closeScanner")) $("closeScanner").addEventListener("click", closeScanner);
    if ($("startCamera")) $("startCamera").addEventListener("click", startBarcodeCamera);
    if ($("labelScanButton") && $("labelImageInput")) {
      $("labelScanButton").addEventListener("click", function () {
        $("labelImageInput").click();
      });
      $("labelImageInput").addEventListener("change", function () {
        recognizeLabelFiles($("labelImageInput").files);
      });
    }

    if ($("authCodeForm")) {
      $("authCodeForm").addEventListener("submit", function (e) {
        e.preventDefault();
        verifyAuthCodeConsumer(($("authCodeInput") && $("authCodeInput").value) || "");
      });
    }
    if ($("scannerAuthCodeBtn")) {
      $("scannerAuthCodeBtn").addEventListener("click", function () {
        verifyAuthCodeConsumer(($("scannerAuthCodeInput") && $("scannerAuthCodeInput").value) || "");
      });
    }

    if ($("viewHistory")) {
      $("viewHistory").addEventListener("click", function () {
        const section = $("history");
        if (section) section.scrollIntoView({ behavior: "smooth" });
      });
    }
    const historyListEl = $("historyList");
    if (historyListEl && !historyListEl._tmHistoryBound) {
      historyListEl._tmHistoryBound = true;
      historyListEl.addEventListener("click", function (e) {
        var t = e.target;
        if (!t) return;
        // Delete button
        var del = t.closest ? t.closest("[data-delete-id]") : null;
        if (del) {
          e.preventDefault();
          e.stopPropagation();
          deleteHistoryItem(del.getAttribute("data-delete-id"));
          return;
        }
        // Re-open result from history row
        var row = t.closest ? t.closest("[data-history-reopen]") : null;
        if (!row) return;
        e.preventDefault();
        var id = row.getAttribute("data-id");
        var list = getHistory();
        var item = null;
        if (String(id).indexOf("idx:") === 0) {
          item = list[Number(String(id).slice(4))];
        } else {
          for (var i = 0; i < list.length; i++) {
            if (String(list[i].id || ("idx:" + i)) === String(id)) {
              item = list[i];
              break;
            }
          }
        }
        if (item) reopenHistoryItem(item);
      });
      historyListEl.addEventListener("keydown", function (e) {
        if (e.key !== "Enter" && e.key !== " ") return;
        var row = e.target && e.target.closest ? e.target.closest("[data-history-reopen]") : null;
        if (!row) return;
        e.preventDefault();
        row.click();
      });
    }

    if ($("clearHistory")) {
      $("clearHistory").addEventListener("click", function () {
        if (confirm("Clear recent activity on this device?")) clearAllHistory();
      });
    }

    document.querySelectorAll(".history-filter").forEach(function (btn) {
      btn.addEventListener("click", function () {
        document.querySelectorAll(".history-filter").forEach(function (b) {
          b.classList.remove("active");
          b.setAttribute("aria-selected", "false");
        });
        btn.classList.add("active");
        btn.setAttribute("aria-selected", "true");
        applyHistoryFilter(btn.getAttribute("data-filter") || "all");
      });
    });

    document.querySelectorAll(".category-card").forEach(function (card) {
      card.addEventListener("click", function () {
        const cat = (card.getAttribute("data-category") || "").trim();
        const map = {
          Food: "indomie",
          Drinks: "coca cola",
          Beauty: "nixoderm",
          "Personal care": "dettol",
          Household: "hypo",
          Electronics: "samsung",
          "Health & medicines": "lonart",
          "Other products": "peak milk"
        };
        const q = map[cat] || cat || "lonart";
        if ($("productSearch")) $("productSearch").value = q;
        showToast("Searching…");
        searchByName(q);
      });
    });

    if ($("alerts")) {
      $("alerts").style.cursor = "pointer";
      $("alerts").addEventListener("click", function (e) {
        e.preventDefault();
        loadSafetyAlerts();
      });
      $("alerts").addEventListener("keydown", function (e) {
        if (e.key === "Enter" || e.key === " ") {
          e.preventDefault();
          loadSafetyAlerts();
        }
      });
    }
    /* Bottom nav: Home / History / Alerts (Scan uses #navScan → openScanner) */
    function setActiveNav(target) {
      document.querySelectorAll(".nav-item[data-target]").forEach(function (b) {
        b.classList.toggle("active", b.getAttribute("data-target") === target);
      });
      var scanBtn = $("navScan");
      if (scanBtn) scanBtn.classList.remove("active");
    }

    function goToSection(target) {
      if (!target) return;
      try { if (typeof closeScanner === "function") closeScanner(); } catch (_) {}

      function scrollToId(id) {
        var el = document.getElementById(id);
        if (!el) return false;
        // Account for sticky topbar + bottom nav
        var top = el.getBoundingClientRect().top + window.pageYOffset - 72;
        window.scrollTo({ top: Math.max(0, top), behavior: "smooth" });
        try { el.setAttribute("tabindex", "-1"); el.focus({ preventScroll: true }); } catch (_) {}
        return true;
      }

      if (target === "alerts") {
        setActiveNav("alerts");
        scrollToId("alerts");
        if (typeof loadSafetyAlerts === "function") {
          try { loadSafetyAlerts(); } catch (e) { console.warn(e); }
        }
        return;
      }
      if (target === "history") {
        setActiveNav("history");
        try { if (typeof displayHistory === "function") displayHistory(); } catch (e) { console.warn(e); }
        scrollToId("history");
        return;
      }
      if (target === "home") {
        setActiveNav("home");
        window.scrollTo({ top: 0, behavior: "smooth" });
        return;
      }
      scrollToId(target);
    }

    window.trueMarkGoToSection = goToSection;

    document.querySelectorAll(".nav-item[data-target]").forEach(function (btn) {
      btn.addEventListener("click", function (e) {
        e.preventDefault();
        goToSection(btn.getAttribute("data-target"));
      });
    });

    /* delegated actions */
    document.addEventListener("click", function (ev) {
      const t = ev.target;
      if (!t || !t.closest) return;

      if (t.closest(".share-result-btn")) {
        ev.preventDefault();
        const titleEl = ($("scanResult") || {}).querySelector
          ? $("scanResult").querySelector("h3")
          : null;
        shareTrueMarkResult(titleEl ? titleEl.textContent : "TrueMark check", linesFromResultBox());
        return;
      }
      if (t.closest(".whatsapp-share-btn")) {
        ev.preventDefault();
        const titleEl = ($("scanResult") || {}).querySelector
          ? $("scanResult").querySelector("h3")
          : null;
        whatsAppShareResult(titleEl ? titleEl.textContent : "TrueMark check", linesFromResultBox());
        return;
      }
      if (t.closest(".save-watch-btn")) {
        ev.preventDefault();
        addToWatchlist(nameFromResultBox());
        return;
      }
      const searchBtn = t.closest("[data-watch-search]");
      if (searchBtn) {
        ev.preventDefault();
        const n = searchBtn.getAttribute("data-watch-search");
        if ($("productSearch")) $("productSearch").value = n;
        searchByName(n);
        return;
      }
      const remBtn = t.closest("[data-watch-remove]");
      if (remBtn) {
        ev.preventDefault();
        removeFromWatchlist(remBtn.getAttribute("data-watch-remove"));
      }
    });

    
    /* Report suspicious product */
    function openReportModal(prefill) {
      prefill = prefill || {};
      const modal = $("reportModal");
      if (!modal) return;
      if ($("reportProduct")) $("reportProduct").value = prefill.product || "";
      if ($("reportBarcode")) $("reportBarcode").value = prefill.barcode || "";
      if ($("reportNafdac")) $("reportNafdac").value = prefill.nafdac || "";
      if ($("reportDetails")) $("reportDetails").value = prefill.details || "";
      if ($("reportStatus")) $("reportStatus").textContent = "";
      modal.classList.add("open");
      modal.setAttribute("aria-hidden", "false");
    }

    function closeReportModal() {
      const modal = $("reportModal");
      if (!modal) return;
      modal.classList.remove("open");
      modal.setAttribute("aria-hidden", "true");
    }

    if ($("reportNavBtn")) {
      $("reportNavBtn").addEventListener("click", function () {
        openReportModal({});
      });
    }
    if ($("closeReport")) $("closeReport").addEventListener("click", closeReportModal);
    if ($("cancelReport")) $("cancelReport").addEventListener("click", closeReportModal);
    if ($("reportModal")) {
      $("reportModal").addEventListener("click", function (e) {
        if (e.target === $("reportModal")) closeReportModal();
      });
    }
    if ($("submitReport")) {
      $("submitReport").addEventListener("click", async function () {
        const details = ($("reportDetails") && $("reportDetails").value.trim()) || "";
        if (!details) {
          if ($("reportStatus")) $("reportStatus").textContent = "Please describe what looks suspicious.";
          return;
        }
        if ($("reportStatus")) $("reportStatus").textContent = "Sending…";
        try {
          const res = await fetch(API_BASE + "/reports", {
            method: "POST",
            headers: { "Content-Type": "application/json" },
            body: JSON.stringify({
              product_name: ($("reportProduct") && $("reportProduct").value) || "",
              barcode: ($("reportBarcode") && $("reportBarcode").value) || "",
              nafdac_number: ($("reportNafdac") && $("reportNafdac").value) || "",
              concern: details,
              details: details
            })
          });
          const data = await res.json().catch(function () { return {}; });
          if (!res.ok || data.success === false) {
            throw new Error(data.error || data.message || "Could not send report");
          }
          if ($("reportStatus")) {
            $("reportStatus").textContent =
              data.message || "Report received. Thank you.";
          }
          showToast("Report submitted");
          setTimeout(closeReportModal, 1200);
        } catch (err) {
          if ($("reportStatus")) {
            $("reportStatus").textContent = err.message || "Submit failed";
          }
        }
      });
    }

    
    /* NAFDAC official link openers (works inside scanner modal) */
    document.addEventListener("click", function (ev) {
      const btn = ev.target && ev.target.closest ? ev.target.closest(".nafdac-open-btn") : null;
      if (!btn) return;
      ev.preventDefault();
      ev.stopPropagation();
      const url = btn.getAttribute("data-url");
      if (url) window.open(url, "_blank", "noopener,noreferrer");
    });

    function runManualNafdacCheck() {
      const input = $("manualNafdacInput");
      const value = input ? input.value.trim() : "";
      if (!value) {
        showToast("Enter a NAFDAC number first");
        return;
      }
      openScanner();
      const scanResult = $("scanResult");
      if (!scanResult) return;
      scanResult.hidden = false;
      scanResult.innerHTML =
        "<h3>NAFDAC number ready</h3>" +
        '<p style="font-size:1.2rem;font-weight:800">' + escapeHTML(value) + "</p>" +
        '<p class="auth-card-lead">TrueMark cannot log into NAFDAC for you. Open the official portal and search this number there.</p>' +
        '<p class="verify-cta">Tap to open official check <span class="verify-arrow">↓</span></p>' +
        '<div class="auth-actions official-verify-actions">' +
        '<button type="button" class="scan-again-button nafdac-open-btn" data-url="https://registration.nafdac.gov.ng/">Open NAPAMS →</button>' +
        '<button type="button" class="scan-again-button nafdac-open-btn" data-url="https://www.nafdac.gov.ng/">Open NAFDAC website →</button>' +
        "</div>" +
        '<button type="button" class="chip-btn" id="copyNafdacReady">Copy number</button>' +
        '<button id="scanAgain" class="scan-again-button" type="button">Done</button>';
      addScanAgainButton();
      const copyBtn = $("copyNafdacReady");
      if (copyBtn) {
        copyBtn.onclick = async function () {
          try {
            await navigator.clipboard.writeText(value);
            showToast("NAFDAC number copied");
          } catch (e) {
            showToast("Copy failed — long-press the number");
          }
        };
      }
      saveScan(value, "NAFDAC number ready to check", "TrueMark NAFDAC");
      if ($("scannerStatus")) {
        $("scannerStatus").textContent = "Open NAPAMS to complete the official check.";
      }
    }

    if ($("manualNafdacBtn")) {
      $("manualNafdacBtn").addEventListener("click", runManualNafdacCheck);
    }
    if ($("manualNafdacInput")) {
      $("manualNafdacInput").addEventListener("keydown", function (e) {
        if (e.key === "Enter") {
          e.preventDefault();
          runManualNafdacCheck();
        }
      });
    }

    document.querySelectorAll("[data-home-try]").forEach(function (btn) {
      btn.addEventListener("click", function () {
        var t = btn.getAttribute("data-home-try");
        if ($("productSearch")) $("productSearch").value = t;
        searchByName(t);
      });
    });

    console.log("TrueMark consumer UI ready.");

    /* PWA install prompt */
    var deferredInstall = null;
    window.addEventListener("beforeinstallprompt", function (e) {
      e.preventDefault();
      deferredInstall = e;
      var bar = $("installBar");
      if (bar) bar.hidden = false;
    });
    var installBtn = $("installAppBtn");
    if (installBtn) {
      installBtn.addEventListener("click", function () {
        if (deferredInstall) {
          deferredInstall.prompt();
          deferredInstall.userChoice.finally(function () {
            deferredInstall = null;
            if ($("installBar")) $("installBar").hidden = true;
          });
        } else {
          showToast("Use browser menu → Install app / Add to Home Screen");
        }
      });
    }
    var installDismiss = $("installDismiss");
    if (installDismiss) {
      installDismiss.addEventListener("click", function () {
        if ($("installBar")) $("installBar").hidden = true;
        try { sessionStorage.setItem("tm_install_dismissed", "1"); } catch (e) {}
      });
    }
    try {
      if (sessionStorage.getItem("tm_install_dismissed") === "1" && $("installBar")) {
        $("installBar").hidden = true;
      }
    } catch (e) {}
  });

  /* Splash */

  /* ---------- First-launch onboarding ---------- */
  /*
   * TWA/APK note: uninstalling the Android app does NOT clear Chrome
   * localStorage for eddysparkle.github.io — the same origin is shared.
   * Bump OB_KEY when you need every user to see onboarding again.
   */
  var OB_KEY = "truemark_onboarding_v3";
  var OB_FORCE_QS = "welcome";

  function isStandaloneApp() {
    try {
      if (window.matchMedia && window.matchMedia("(display-mode: standalone)").matches) return true;
      if (window.matchMedia && window.matchMedia("(display-mode: fullscreen)").matches) return true;
      if (window.navigator.standalone === true) return true; // iOS Safari Add to Home
      // TWA / installed related apps often use standalone
      if (document.referrer && /android-app:\/\//i.test(document.referrer)) return true;
    } catch (e) {}
    return false;
  }

  function shouldShowOnboarding() {
    try {
      var params = new URLSearchParams(window.location.search || "");
      if (params.get(OB_FORCE_QS) === "1" || params.get("onboarding") === "1") return true;
      if (window.location.hash === "#onboarding" || window.location.hash === "#welcome") return true;
      return localStorage.getItem(OB_KEY) !== "1";
    } catch (e) {
      return true;
    }
  }

  function markOnboardingDone() {
    try {
      localStorage.setItem(OB_KEY, "1");
      // Clean force query so refresh does not loop
      if (window.history && window.history.replaceState) {
        var u = new URL(window.location.href);
        u.searchParams.delete(OB_FORCE_QS);
        u.searchParams.delete("onboarding");
        if (u.hash === "#onboarding" || u.hash === "#welcome") u.hash = "";
        window.history.replaceState({}, "", u.pathname + u.search + u.hash);
      }
    } catch (e) {}
  }

  function hideOnboarding() {
    var el = $("onboarding");
    if (!el) return;
    el.hidden = true;
    el.setAttribute("aria-hidden", "true");
    document.body.classList.remove("onboarding-open");
  }

  function showOnboarding() {
    var el = $("onboarding");
    if (!el) {
      console.warn("TrueMark: onboarding element missing");
      return;
    }
    el.hidden = false;
    el.removeAttribute("hidden");
    el.setAttribute("aria-hidden", "false");
    document.body.classList.add("onboarding-open");
    // Ensure onboarding sits above everything
    el.style.display = "flex";
    el.style.zIndex = "10000";

    var i = 0;
    var slides = el.querySelectorAll(".ob-slide");
    var dots = el.querySelectorAll("[data-ob-dot]");
    if (!slides.length) return;

    function go(n) {
      i = (n + slides.length) % slides.length;
      slides.forEach(function (s, idx) {
        s.classList.toggle("is-active", idx === i);
      });
      dots.forEach(function (d, idx) {
        d.classList.toggle("is-active", idx === i);
      });
    }
    go(0);

    dots.forEach(function (d) {
      d.onclick = function () {
        go(Number(d.getAttribute("data-ob-dot")) || 0);
      };
    });

    if (showOnboarding._timer) clearInterval(showOnboarding._timer);
    showOnboarding._timer = setInterval(function () {
      if (el.hidden || el.getAttribute("aria-hidden") === "true") {
        clearInterval(showOnboarding._timer);
        return;
      }
      go(i + 1);
    }, 4500);

    var startX = 0;
    el.ontouchstart = function (e) {
      if (e.touches && e.touches[0]) startX = e.touches[0].clientX;
    };
    el.ontouchend = function (e) {
      if (!e.changedTouches || !e.changedTouches[0]) return;
      var dx = e.changedTouches[0].clientX - startX;
      if (dx > 50) go(i - 1);
      else if (dx < -50) go(i + 1);
    };

    var gs = $("obGetStarted");
    var li = $("obLogin");
    if (gs) {
      gs.textContent = "Get Started";
      gs.onclick = function () {
        markOnboardingDone();
        hideOnboarding();
        el.style.display = "none";
        if (showOnboarding._timer) clearInterval(showOnboarding._timer);
        // Open registration form for new prospects
        setTimeout(function () {
          if (typeof window.trueMarkOpenAuth === "function") {
            window.trueMarkOpenAuth("signup");
          } else {
            var modal = $("authModal");
            if (modal) {
              modal.classList.add("open");
              modal.setAttribute("aria-hidden", "false");
            }
            var title = $("authTitle");
            var submit = $("authSubmit");
            var nameRow = $("authNameRow");
            var switchBtn = $("authSwitch");
            if (title) title.textContent = "Create your TrueMark account";
            if (submit) {
              submit.textContent = "Create account";
              submit.dataset.mode = "signup";
            }
            if (nameRow) nameRow.hidden = false;
            if (switchBtn) switchBtn.textContent = "Already have an account? Log in";
          }
        }, 200);
      };
    }
    var sk = $("obSkip");
    if (sk) {
      sk.onclick = function () {
        markOnboardingDone();
        hideOnboarding();
        el.style.display = "none";
        if (showOnboarding._timer) clearInterval(showOnboarding._timer);
      };
    }
    if (li) {
      li.textContent = "Log In";
      li.onclick = function () {
        markOnboardingDone();
        hideOnboarding();
        el.style.display = "none";
        if (showOnboarding._timer) clearInterval(showOnboarding._timer);
        setTimeout(function () {
          if (typeof window.trueMarkOpenAuth === "function") {
            window.trueMarkOpenAuth("login");
          } else {
            var profile = $("profileIcon");
            if (profile) profile.click();
          }
        }, 200);
      };
    }
  }

  function revealAppShell() {
    document.body.classList.add("app-shell-ready");
  }

  function hideSplash() {
    var el = $("appSplash");
    var needWelcome = false;
    try {
      needWelcome = shouldShowOnboarding();
    } catch (e) {
      needWelcome = false;
    }

    // Show onboarding FIRST so the bottom nav never flashes underneath
    if (needWelcome) {
      showOnboarding();
    }

    if (el) {
      el.classList.add("is-done");
      el.setAttribute("aria-hidden", "true");
      setTimeout(function () {
        if (el.parentNode) el.parentNode.removeChild(el);
      }, 450);
    }

    if (!needWelcome) {
      revealAppShell();
    }
    // When onboarding is open, shell reveals only after hideOnboarding()
  }

  var _origHideOnboarding = hideOnboarding;
  hideOnboarding = function () {
    _origHideOnboarding();
    revealAppShell();
  };

  window.addEventListener("load", function () {
    setTimeout(hideSplash, 700);
  });
  if (document.readyState === "complete") setTimeout(hideSplash, 700);
})();
