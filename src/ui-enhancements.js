// ── UI Enhancements: Animations, Transitions, Interactions ──────────────────

/**
 * Apply staggered entrance animation to list items.
 * Sets the CSS variable --i on each child so the animation-delay
 * in CSS creates a cascading entrance effect.
 *
 * @param {HTMLElement} container — parent element containing the items
 * @param {string} [selector] — CSS selector for the items (default: direct children)
 * @param {number} [maxStagger=12] — max items to stagger (rest appear instantly)
 */
export function applyStagger(container, selector, maxStagger = 12) {
  if (!container) return;
  const items = selector
    ? container.querySelectorAll(selector)
    : container.children;
  for (let i = 0; i < items.length; i++) {
    // Items beyond maxStagger get no delay (appear instantly)
    items[i].style.setProperty("--i", i < maxStagger ? i : 0);
  }
}

// Animated number counter
export function animateValue(element, start, end, duration = 600) {
  if (!element) return;
  const startTime = performance.now();
  const diff = end - start;

  function update(currentTime) {
    const elapsed = currentTime - startTime;
    const progress = Math.min(elapsed / duration, 1);
    const eased = 1 - Math.pow(1 - progress, 3);
    const current = start + diff * eased;
    element.textContent = element._formatter ? element._formatter(current) : Math.round(current).toLocaleString();
    if (progress < 1) requestAnimationFrame(update);
  }

  requestAnimationFrame(update);
}

// Touch ripple effect — returns a cleanup function to remove the listener
export function initRippleEffect() {
  const handler = (e) => {
    const target = e.target.closest(".tab-nav__btn, .primary-btn, .secondary-btn, .small-btn, .tx-type-btn, .quick-chip, .fab, .icon-btn");
    if (!target || e.button !== 0) return;

    const rect = target.getBoundingClientRect();
    const ripple = document.createElement("span");
    ripple.className = "ripple-effect";
    const size = Math.max(rect.width, rect.height) * 2;
    ripple.style.width = ripple.style.height = `${size}px`;
    ripple.style.left = `${e.clientX - rect.left - size / 2}px`;
    ripple.style.top = `${e.clientY - rect.top - size / 2}px`;
    // Ensure target is a positioning context without permanently modifying inline styles
    const computed = getComputedStyle(target);
    if (computed.position === "static") target.style.position = "relative";
    const prevOverflow = target.style.overflow;
    target.style.overflow = "hidden";
    target.appendChild(ripple);
    ripple.addEventListener("animationend", () => {
      target.style.overflow = prevOverflow;
      ripple.remove();
    });
  };
  document.addEventListener("pointerdown", handler);
  return () => document.removeEventListener("pointerdown", handler);
}

// Page transition fallback — adds a subtle fade-in for panels shown
// outside of switchTab() (e.g., direct hidden-attribute changes).
// switchTab() uses its own directional slide animations, so this
// only fires when no slide class is already applied.
// Returns a cleanup function to disconnect the observer.
export function initPageTransitions() {
  const panels = document.querySelectorAll(".tab-panel");
  const observer = new MutationObserver((mutations) => {
    for (const m of mutations) {
      if (m.attributeName === "hidden" && !m.target.hidden) {
        // Skip if switchTab already applied a directional slide
        if (m.target.classList.contains("tab-panel--slide-left") ||
            m.target.classList.contains("tab-panel--slide-right")) continue;
        m.target.classList.add("tab-panel--entering");
        m.target.addEventListener("animationend", () => {
          m.target.classList.remove("tab-panel--entering");
        }, { once: true });
      }
    }
  });
  panels.forEach((p) => observer.observe(p, { attributes: true }));
  return () => observer.disconnect();
}

// Scroll-linked header blur — returns a cleanup function
export function initScrollHeader() {
  const header = document.querySelector(".topbar");
  if (!header) return () => {};
  let ticking = false;

  const handler = () => {
    if (ticking) return;
    ticking = true;
    requestAnimationFrame(() => {
      header.classList.toggle("topbar--scrolled", window.scrollY > 10);
      ticking = false;
    });
  };
  window.addEventListener("scroll", handler, { passive: true });
  return () => window.removeEventListener("scroll", handler);
}


// Haptic feedback
export function haptic(style = "light") {
  if (!navigator.vibrate) return;
  if (style === "light") navigator.vibrate(10);
  else if (style === "medium") navigator.vibrate(30);
  else if (style === "success") navigator.vibrate([20, 50, 20]);
}

// Success animation burst
export function showSuccessAnimation(container) {
  const burst = document.createElement("div");
  burst.className = "success-burst";
  burst.innerHTML = '<svg width="48" height="48" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.5" stroke-linecap="round" stroke-linejoin="round"><circle cx="12" cy="12" r="10" class="success-burst__circle"/><polyline points="8 12 11 15 16 9" class="success-burst__check"/></svg>';
  (container || document.body).appendChild(burst);
  burst.addEventListener("animationend", () => burst.remove());
}

// Swipe-to-delete on history items — returns a cleanup function
export function initSwipeToDelete(listEl, onDelete) {
  if (!listEl) return () => {};
  let startX = 0, startY = 0, swiping = null, threshold = 80;

  function resetItem(item) {
    item.style.transform = "";
    item.style.transition = "";
    item.classList.remove("swiping", "history-item--delete-ready");
  }

  const onTouchStart = (e) => {
    const item = e.target.closest(".history-item");
    if (!item) return;
    startX = e.touches[0].clientX;
    startY = e.touches[0].clientY;
    swiping = item;
    swiping.style.transition = "none";
    swiping.classList.add("swiping");
  };

  const onTouchMove = (e) => {
    if (!swiping) return;
    const dx = e.touches[0].clientX - startX;
    const dy = e.touches[0].clientY - startY;
    if (Math.abs(dy) > Math.abs(dx)) { resetItem(swiping); swiping = null; return; }
    if (dx > 0) return;
    const clamped = Math.max(dx, -120);
    swiping.style.transform = `translateX(${clamped}px)`;
    if (Math.abs(dx) > threshold) swiping.classList.add("history-item--delete-ready");
    else swiping.classList.remove("history-item--delete-ready");
  };

  const onTouchEnd = async () => {
    if (!swiping) return;
    const item = swiping;
    swiping = null;
    item.style.transition = "";
    if (item.classList.contains("history-item--delete-ready")) {
      item.classList.remove("history-item--delete-ready");
      item.style.transform = "translateX(-90px)";
      const id = item.dataset.id;
      if (id && onDelete) {
        await onDelete(id);
        resetItem(item);
      } else {
        resetItem(item);
      }
    } else {
      resetItem(item);
    }
  };

  listEl.addEventListener("touchstart", onTouchStart, { passive: true });
  listEl.addEventListener("touchmove", onTouchMove, { passive: true });
  listEl.addEventListener("touchend", onTouchEnd);

  return () => {
    listEl.removeEventListener("touchstart", onTouchStart);
    listEl.removeEventListener("touchmove", onTouchMove);
    listEl.removeEventListener("touchend", onTouchEnd);
  };
}

// ── View Transitions (Progressive Enhancement) ──────────────────────────
// Wraps DOM updates in the View Transitions API when available.
// Falls back to a plain callback in unsupported browsers.

/**
 * Run a DOM update wrapped in a View Transition if supported.
 * @param {Function} updateFn — the DOM update to perform
 * @returns {Promise<void>}
 */
export function withViewTransition(updateFn) {
  if (document.startViewTransition) {
    // Catch "AbortError" silently on BOTH promises — mobile browsers abort
    // transitions when viewport size changes (e.g., virtual keyboard open/close).
    // Both `ready` and `finished` reject independently with AbortError;
    // catching only `finished` leaves `ready` as an unhandled rejection.
    const transition = document.startViewTransition(updateFn);
    transition.ready.catch(() => {});
    return transition.finished.catch(() => {});
  }
  updateFn();
  return Promise.resolve();
}

// ── Celebration Sounds (opt-in) ──────────────────────────────────────────
// Synthesized via Web Audio API — no audio files needed.
// All sounds are short, pleasant, and non-intrusive.

let _audioCtx = null;
let _soundEnabled = false;
let _audioInactivityTimer = null;

function getAudioCtx() {
  // Reset inactivity timer — close AudioContext after 30s of silence to free resources
  if (_audioInactivityTimer) clearTimeout(_audioInactivityTimer);
  _audioInactivityTimer = setTimeout(() => {
    if (_audioCtx && _audioCtx.state !== "closed") {
      _audioCtx.close().catch(() => {});
      _audioCtx = null;
    }
  }, 30000);

  if (!_audioCtx) {
    try {
      _audioCtx = new (window.AudioContext || window.webkitAudioContext)();
    } catch { return null; }
  }
  if (_audioCtx.state === "suspended") _audioCtx.resume().catch(() => {});
  return _audioCtx;
}

/** Enable/disable celebration sounds. */
export function setSoundEnabled(enabled) {
  _soundEnabled = !!enabled;
  localStorage.setItem("celebration_sounds", _soundEnabled ? "1" : "0");
}

/** Check if sounds are enabled. */
export function isSoundEnabled() {
  if (_soundEnabled) return true;
  _soundEnabled = localStorage.getItem("celebration_sounds") === "1";
  return _soundEnabled;
}

/**
 * Play a short synthesized sound.
 * @param {"success"|"send"|"celebrate"|"pop"} type
 */
export function playSound(type = "success") {
  if (!isSoundEnabled()) return;
  const ctx = getAudioCtx();
  if (!ctx) return;

  const now = ctx.currentTime;
  const osc = ctx.createOscillator();
  const gain = ctx.createGain();
  osc.connect(gain);
  gain.connect(ctx.destination);

  switch (type) {
    case "success":
      // Two-note ascending chime: C5 → E5
      osc.type = "sine";
      osc.frequency.setValueAtTime(523.25, now);        // C5
      osc.frequency.setValueAtTime(659.25, now + 0.08);  // E5
      gain.gain.setValueAtTime(0.12, now);
      gain.gain.exponentialRampToValueAtTime(0.001, now + 0.25);
      osc.start(now);
      osc.stop(now + 0.25);
      break;

    case "send":
      // Quick "whoosh" — rising frequency with fast decay
      osc.type = "sine";
      osc.frequency.setValueAtTime(300, now);
      osc.frequency.exponentialRampToValueAtTime(900, now + 0.1);
      gain.gain.setValueAtTime(0.08, now);
      gain.gain.exponentialRampToValueAtTime(0.001, now + 0.15);
      osc.start(now);
      osc.stop(now + 0.15);
      break;

    case "celebrate":
      // Three-note celebration: C5 → E5 → G5
      osc.type = "sine";
      osc.frequency.setValueAtTime(523.25, now);        // C5
      osc.frequency.setValueAtTime(659.25, now + 0.1);  // E5
      osc.frequency.setValueAtTime(783.99, now + 0.2);  // G5
      gain.gain.setValueAtTime(0.1, now);
      gain.gain.setValueAtTime(0.1, now + 0.2);
      gain.gain.exponentialRampToValueAtTime(0.001, now + 0.4);
      osc.start(now);
      osc.stop(now + 0.4);
      break;

    case "pop":
      // Quick pop — single high note
      osc.type = "sine";
      osc.frequency.setValueAtTime(880, now);
      gain.gain.setValueAtTime(0.06, now);
      gain.gain.exponentialRampToValueAtTime(0.001, now + 0.08);
      osc.start(now);
      osc.stop(now + 0.08);
      break;
  }
}

/**
 * Pull-to-refresh for the dashboard.
 * Scoped to the dashboard panel. Returns a cleanup function.
 *
 * @param {Function} onRefresh — async function called on pull release
 * @returns {Function} cleanup function to remove listeners
 */
export function initPullToRefresh(onRefresh) {
  const indicator = document.getElementById("ptrIndicator");
  const dashboardPanel = document.querySelector("#panelDashboard");
  if (!indicator || !dashboardPanel) return () => {};

  const spinner = indicator.querySelector(".ptr-indicator__spinner");
  const textEl = indicator.querySelector(".ptr-indicator__text");

  let startY = 0;
  let pulling = false;
  let isRefreshing = false;
  const THRESHOLD = 70;
  const MAX_PULL = 110;

  const onTouchStart = (e) => {
    if (isRefreshing) return;
    if (window.scrollY > 5) return;
    if (dashboardPanel.hidden) return;
    startY = e.touches[0].clientY;
    pulling = true;
  };

  const onTouchMove = (e) => {
    if (!pulling || isRefreshing) return;
    const dy = e.touches[0].clientY - startY;
    if (dy < 0) { pulling = false; return; }

    const progress = Math.min(dy / THRESHOLD, 1);
    const translate = Math.min(dy * 0.5, MAX_PULL);

    indicator.style.transform = `translateY(${translate - 50}px)`;
    indicator.style.opacity = String(Math.min(progress, 1));

    if (spinner) {
      spinner.style.transform = `rotate(${dy * 2}deg)`;
    }

    if (progress >= 1) {
      textEl.textContent = "Release to refresh";
      indicator.classList.add("ptr-indicator--ready");
    } else {
      textEl.textContent = "Pull to refresh";
      indicator.classList.remove("ptr-indicator--ready");
    }
  };

  const onTouchEnd = async () => {
    if (!pulling) return;
    pulling = false;

    const isReady = indicator.classList.contains("ptr-indicator--ready");
    if (isReady && !isRefreshing) {
      isRefreshing = true;
      indicator.classList.add("ptr-indicator--refreshing");
      indicator.classList.remove("ptr-indicator--ready");
      textEl.textContent = "Refreshing...";
      indicator.style.transform = "translateY(10px)";
      indicator.style.opacity = "1";

      // Safety timeout: force-clear isRefreshing if timers are throttled
      const safetyTimer = setTimeout(() => {
        isRefreshing = false;
        indicator.classList.remove("ptr-indicator--refreshing");
      }, 3000);

      try {
        await onRefresh();
      } catch (err) {
        console.warn("[PTR] Refresh failed:", err);
      }

      textEl.textContent = "Done ✓";
      haptic("success");

      setTimeout(() => {
        clearTimeout(safetyTimer);
        indicator.style.transition = "transform 0.3s ease, opacity 0.3s ease";
        indicator.style.transform = "translateY(-50px)";
        indicator.style.opacity = "0";
        indicator.classList.remove("ptr-indicator--refreshing");
        setTimeout(() => {
          indicator.style.transition = "";
          isRefreshing = false;
        }, 350);
      }, 600);
    } else {
      indicator.style.transition = "transform 0.3s ease, opacity 0.3s ease";
      indicator.style.transform = "translateY(-50px)";
      indicator.style.opacity = "0";
      indicator.classList.remove("ptr-indicator--ready");
      setTimeout(() => {
        indicator.style.transition = "";
      }, 300);
    }
  };

  dashboardPanel.addEventListener("touchstart", onTouchStart, { passive: true });
  dashboardPanel.addEventListener("touchmove", onTouchMove, { passive: true });
  dashboardPanel.addEventListener("touchend", onTouchEnd);

  return () => {
    dashboardPanel.removeEventListener("touchstart", onTouchStart);
    dashboardPanel.removeEventListener("touchmove", onTouchMove);
    dashboardPanel.removeEventListener("touchend", onTouchEnd);
  };
}

// Swipe gesture for tabs — returns a cleanup function
export function initSwipeNavigation(tabs, switchTabFn) {
  let startX = 0;
  let startY = 0;

  const main = document.querySelector("main");
  if (!main) return () => {};

  let swipeTarget = null;

  const onTouchStart = (e) => {
    startX = e.touches[0].clientX;
    startY = e.touches[0].clientY;
    swipeTarget = e.target;
  };

  const onTouchEnd = (e) => {
    const dx = e.changedTouches[0].clientX - startX;
    const dy = e.changedTouches[0].clientY - startY;
    if (Math.abs(dx) < 60 || Math.abs(dy) > Math.abs(dx)) return;

    if (swipeTarget && swipeTarget.closest(".modal-overlay:not(.hidden), .settings-panel:not(.hidden), .bottom-sheet:not(.hidden)")) return;

    let el = swipeTarget;
    while (el && el !== main) {
      const ox = getComputedStyle(el).overflowX;
      if (ox === "auto" || ox === "scroll") return;
      el = el.parentElement;
    }

    const activeIdx = tabs.findIndex((t) => !t.panel.hidden);
    if (activeIdx === -1) return;

    if (dx < -60 && activeIdx < tabs.length - 1) {
      switchTabFn(tabs[activeIdx + 1].key);
      haptic("light");
    } else if (dx > 60 && activeIdx > 0) {
      switchTabFn(tabs[activeIdx - 1].key);
      haptic("light");
    }
  };

  main.addEventListener("touchstart", onTouchStart, { passive: true });
  main.addEventListener("touchend", onTouchEnd, { passive: true });

  return () => {
    main.removeEventListener("touchstart", onTouchStart);
    main.removeEventListener("touchend", onTouchEnd);
  };
}
