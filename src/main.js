import "./style.css";
import { registerSW } from "virtual:pwa-register";
import {
  animateValue,
  applyStagger,
  initRippleEffect,
  initPageTransitions,
  initScrollHeader,

  haptic,
  showSuccessAnimation,
  initSwipeNavigation,
  initPullToRefresh,
  playSound,
  setSoundEnabled,
  isSoundEnabled,
  withViewTransition,
} from "./ui-enhancements.js";
import { createUserWithEmailAndPassword, onAuthStateChanged, signInWithEmailAndPassword, signOut } from "firebase/auth";
import { collection, doc, onSnapshot, orderBy, query, setDoc } from "firebase/firestore";

import { appSettings, pushConfig } from "./firebase-config.js";
import { auth, firestore, isFirebaseConfigured } from "./firebase.js";
import {
  bulkPutExpenses,
  getAllAccounts,
  getAllExpenses,
  getAccount,
  getExpense,
  getPendingAccounts,
  getPendingExpenses,
  markAccountSynced,
  markAccountSyncError,
  markExpenseSynced,
  markExpenseSyncError,
  putAccount,
  putExpense,
  putBudget,
  getAllBudgets,
  deleteBudget,
  putRecurring,
  getAllRecurring,
  deleteRecurring,
  getActiveRecurring,
  putWaterRotation,
  getWaterRotation,
  getAllWaterRotations,
  deleteWaterRotation,
  getActiveWaterRotations,
  getSetting,
  putSetting,
  resetAllData,
} from "./local-db.js";
import {
  requestNotificationPermission,
  getNotificationPermission,
  startReminderLoop,
  scheduleExactReminders,
  clearScheduledTimers,
  calculateNextDate,
  isReminderDueToday,
  formatRelativeDate,
  resetShownNotifications,
} from "./reminder-engine.js";
import {
  isPushSupported,
  isPushSubscribed,
  subscribeToPush,
  unsubscribeFromPush,
  syncScheduleToWorker,
  ensureSubscriptionSynced,
  getPushStatus,
} from "./push-manager.js";
import {
  getPositiveGreeting,
  getPostEntryMessage,
  getDailyQuote,
  calculateStreak,
  getStreakDisplay,
  checkMilestones,
  getPositiveSavingsMessage,
  getTodayMessage,
  miniConfetti,
  emojiRain,
  getWeeklySummary,
  getMonthlySummary,
} from "./positivity-engine.js";
import {
  calculateAccountBalance,
  calculateAllAccountBalances,
  calculateTotalAvailableBalance,
  calculateBalanceAfterEachTransaction,
  normalizeType,
} from "./balance-engine.js";
import {
  generateYearWrapup,
  WRAPUP_SLIDES,
  getClosingMessage,
} from "./year-wrapup-engine.js";
import {
  generateSmartBudgets,
  applySmartBudgets,
  getBudgetCompassion,
  getOverallBudgetHealth,
} from "./smart-budget-engine.js";
import {
  generateSmartStart,
  SMART_START_SLIDES,
  shouldShowSmartStart,
} from "./smart-start-engine.js";
import { parseExpense } from "./parser.js";
import {
  isWebAuthnAvailable,
  isAppLockEnabled,
  enableAppLock,
  disableAppLock,
  verifyWithBiometrics,
} from "./app-lock.js";
// insights-engine.js is lazy-loaded where needed
import {
  logAudit as _logAudit,
  pruneOldAuditEntries,
  getAuditLog,
  getAuditLogCount,
  formatAuditEntry,
  relativeTime,
} from "./audit-log.js";

function logAudit(...args) {
  _logAudit(...args).catch((err) => console.warn("Audit log write failed:", err));
}
// chart-engine.js is lazy-loaded where needed
import { initErrorMonitor, reportError } from "./error-monitor.js";
import { initAnalytics, trackEvent, trackScreen } from "./analytics.js";

// ── Initialize Monitoring ───────────────────────────────────────────────────
initErrorMonitor();
initAnalytics();

// ── Global Error Handling ───────────────────────────────────────────────────
window.addEventListener("unhandledrejection", (event) => {
  console.error("Unhandled promise rejection:", event.reason);
  reportError(event.reason, "unhandledrejection");
  const msg = event.reason?.message || "An unexpected error occurred.";
  const toast = document.querySelector("#toast");
  if (toast) {
    toast.textContent = msg;
    toast.classList.remove("hidden");
    setTimeout(() => toast.classList.add("hidden"), 3500);
  }
});

// ── PWA Registration ────────────────────────────────────────────────────────
registerSW({
  immediate: true,
  onOfflineReady() {
    showToast("The app is ready to work offline.");
  },
  onNeedRefresh() {
    showToast("A new version is available. Reopen the app to update.");
  },
});

// ── Background Reminder Registration ────────────────────────────────────────
// Register MULTIPLE strategies to maximize notification reliability:
// 1) Periodic Background Sync  — wakes SW even when app is closed
// 2) One-shot Background Sync  — fires on connectivity changes
// 3) Immediate SW check         — on app open
// 4) Background heartbeat       — keeps SW alive when app tab is in background

async function registerBackgroundReminders() {
  if (!("serviceWorker" in navigator)) return;
  try {
    const registration = await navigator.serviceWorker.ready;

    // 1) Periodic Background Sync — register with AGGRESSIVE intervals
    //    Chrome adjusts based on site engagement; for daily-use apps it fires
    //    more frequently. We register two tags for redundancy.
    if ("periodicSync" in registration) {
      try {
        const status = await navigator.permissions.query({ name: "periodic-background-sync" });
        if (status.state === "granted") {
          // Primary: 1-hour interval
          await registration.periodicSync.register("water-reminder-check", {
            minInterval: 1 * 60 * 60 * 1000, // 1 hour
          });
          // Secondary: more frequent tag (Chrome may honor for installed PWAs)
          await registration.periodicSync.register("water-reminder-frequent", {
            minInterval: 30 * 60 * 1000, // 30 minutes (Chrome may clamp higher)
          });
          console.log("[PWA] ✅ Periodic background sync registered (1h + 30min)");
        } else {
          console.log("[PWA] Periodic sync permission:", status.state);
        }
      } catch (err) {
        console.warn("[PWA] Periodic sync registration failed:", err);
      }
    }

    // 2) One-shot Background Sync (fallback: fires on connectivity changes)
    if ("sync" in registration) {
      try {
        await registration.sync.register("water-reminder-check");
        console.log("[PWA] ✅ One-shot background sync registered");
      } catch (err) {
        console.warn("[PWA] One-shot sync registration failed:", err);
      }
    }

    // 3) Ask SW to check reminders right now (immediate check on app open)
    if (registration.active) {
      registration.active.postMessage({ type: "CHECK_WATER_REMINDERS" });
    }
  } catch (err) {
    console.warn("[PWA] Background reminder registration failed:", err);
  }
}

// ── Background Heartbeat ────────────────────────────────────────────────────
// When the user switches away from the app (tab goes to background), we keep
// the Service Worker alive by sending it a HEARTBEAT message every 60 seconds.
// This ensures notifications fire even when the user is using another app,
// as long as the browser tab still exists.
//
// When the tab comes back to foreground, the heartbeat stops (the in-app
// reminder loop handles things while visible).

let _bgHeartbeatId = null;

function startBackgroundHeartbeat() {
  if (_bgHeartbeatId) return; // Already running
  _bgHeartbeatId = setInterval(async () => {
    try {
      const reg = await navigator.serviceWorker.ready;
      if (reg.active) {
        reg.active.postMessage({ type: "HEARTBEAT" });
      }
    } catch (_) { /* ignore */ }
  }, 60_000); // Every 60 seconds
  console.log("[PWA] 💓 Background heartbeat started");
}

function stopBackgroundHeartbeat() {
  if (_bgHeartbeatId) {
    clearInterval(_bgHeartbeatId);
    _bgHeartbeatId = null;
    console.log("[PWA] 💤 Background heartbeat stopped");
  }
}

// Listen for visibility changes
document.addEventListener("visibilitychange", () => {
  if (document.visibilityState === "hidden") {
    // App went to background — start heartbeat to keep SW alive
    startBackgroundHeartbeat();
  } else {
    // App came to foreground — stop heartbeat, do an immediate check
    stopBackgroundHeartbeat();
    navigator.serviceWorker?.ready?.then((reg) => {
      if (reg.active) reg.active.postMessage({ type: "CHECK_WATER_REMINDERS" });
    }).catch(() => {});

    // CRITICAL: Re-sync subscription endpoint + rotations to Worker on EVERY
    // foreground event. Chrome may silently change the push endpoint, so we
    // must keep the Worker's record up-to-date.
    // ensureSubscriptionSynced handles: endpoint changes, lost subscriptions,
    // and pending retries — no separate retryPendingSync call needed.
    getActiveWaterRotations()
      .then((rots) => ensureSubscriptionSynced(rots))
      .catch(() => {});

    // Check for missed reminders and show catch-up notification
    checkMissedReminders();
  }
});

// Register after a short delay to let the app initialize
setTimeout(registerBackgroundReminders, 5000);

// ── Missed Reminder Catch-Up ───────────────────────────────────────────────
// When the user opens the app after a notification was missed (browser was
// closed, push failed, etc.), detect it and show an in-app catch-up toast.
// This guarantees the user ALWAYS sees the reminder eventually.

async function checkMissedReminders() {
  try {
    const rotations = await getActiveWaterRotations();
    if (!rotations.length) return;

    const now = new Date();
    const todayStr = localDateKey();

    // Per-rotation tracking: only mark individual rotations as caught up,
    // so a user with reminders at 14:00 and 17:30 gets both catch-ups
    // when opening the app at different times.
    const shownRaw = await getSetting(`missed-reminder-shown:${todayStr}`);
    const shownRotIds = new Set(shownRaw || []);

    let newlyCaught = false;
    let swPinged = false;

    for (const rot of rotations) {
      if (!rot.active) continue;
      // Use cycle-based check to handle stale nextDate
      if (!isReminderDueToday(rot)) continue;
      // Skip if we already showed catch-up for this specific rotation
      if (shownRotIds.has(rot.id)) continue;

      const reminderTime = rot.reminderTime || "17:30";
      const [h, m] = reminderTime.split(":").map(Number);
      if (Number.isNaN(h) || Number.isNaN(m)) continue;

      // Check if we're past the reminder time
      if (now.getHours() > h || (now.getHours() === h && now.getMinutes() >= m)) {
        showToast(`🚰 ${rot.name} — Innikku thanneer murai! 💧`, "info");
        shownRotIds.add(rot.id);
        newlyCaught = true;

        // Ping SW once (not per-rotation) to trigger its own dedup check
        if (!swPinged) {
          navigator.serviceWorker?.ready?.then((reg) => {
            if (reg.active) reg.active.postMessage({ type: "CHECK_WATER_REMINDERS" });
          }).catch(() => {});
          swPinged = true;
        }
      }
    }

    // Persist per-rotation tracking (only if something new was caught)
    if (newlyCaught) {
      await putSetting(`missed-reminder-shown:${todayStr}`, [...shownRotIds]);
    }
  } catch (err) {
    console.warn("[Reminder] Missed reminder check failed:", err);
  }
}

// Run missed-reminder check on startup too (not just foreground events)
setTimeout(checkMissedReminders, 4000);

// ── Push Subscription Status Cache ──────────────────────────────────────────
// Cached synchronously for use in render functions (async check runs in background)
let _pushSubscribedCache = false;

function refreshPushStatusCache() {
  if (!isPushSupported()) return;
  isPushSubscribed().then((subscribed) => {
    const changed = _pushSubscribedCache !== subscribed;
    _pushSubscribedCache = subscribed;
    // If status changed, re-render the water rotation section
    if (changed) renderWaterRotations();
  }).catch(() => {});
}

// Check on startup after a short delay
setTimeout(refreshPushStatusCache, 3000);

// CRITICAL: On every app open, re-sync subscription to Worker.
// Chrome may change the push endpoint at any time (session restore, browser
// update, etc.). If the Worker has a stale endpoint, pushes silently fail.
setTimeout(() => {
  getActiveWaterRotations()
    .then((rots) => ensureSubscriptionSynced(rots))
    .catch(() => {});
}, 6000);

// ── Constants ───────────────────────────────────────────────────────────────
const CATEGORIES = [
  "Food",
  "Groceries",
  "Bills",
  "Transport",
  "Shopping",
  "Health",
  "Salary",
  "Income",
  "Entertainment",
  "Education",
  "Other",
];

const CATEGORY_KEYWORDS = {
  Food: ["lunch", "dinner", "breakfast", "snack", "restaurant", "food", "tea", "coffee", "swiggy", "zomato", "hotel"],
  Groceries: ["grocery", "groceries", "vegetable", "vegetables", "milk", "supermarket"],
  Bills: ["electricity", "bill", "recharge", "internet", "wifi", "rent", "emi", "gas"],
  Transport: ["petrol", "diesel", "fuel", "bus", "train", "taxi", "uber", "ola", "auto", "parking", "toll"],
  Shopping: ["shopping", "dress", "shirt", "shoe", "amazon", "flipkart"],
  Health: ["medicine", "medical", "doctor", "hospital", "pharmacy", "health"],
  Salary: ["salary"],
  Income: ["income", "received", "credited", "bonus", "freelance"],
  Entertainment: ["movie", "cinema", "netflix", "prime", "game"],
  Education: ["course", "book", "school", "college", "training"],
};

function suggestCategory(description) {
  if (!description) return "Other";
  const lower = description.toLowerCase();
  for (const [cat, words] of Object.entries(CATEGORY_KEYWORDS)) {
    if (words.some((w) => lower.includes(w))) return cat;
  }
  return "Other";
}

// ── Debounce Utility ───────────────────────────────────────────────────────
function debounce(fn, ms = 250) {
  let timer;
  return (...args) => {
    clearTimeout(timer);
    timer = setTimeout(() => fn(...args), ms);
  };
}

// ── DOM Elements ────────────────────────────────────────────────────────────
const el = {
  setupBanner: document.querySelector("#setupBanner"),
  authScreen: document.querySelector("#authScreen"),
  appScreen: document.querySelector("#appScreen"),
  emailInput: document.querySelector("#emailInput"),
  passwordInput: document.querySelector("#passwordInput"),
  signInBtn: document.querySelector("#signInBtn"),
  createAccountBtn: document.querySelector("#createAccountBtn"),
  authMessage: document.querySelector("#authMessage"),
  logoutBtn: document.querySelector("#logoutBtn"),
  installBtn: document.querySelector("#installBtn"),
  networkBadge: document.querySelector("#networkBadge"),
  syncBadge: document.querySelector("#syncBadge"),
  lastSyncedTime: document.querySelector("#lastSyncedTime"),
  darkModeToggle: document.querySelector("#darkModeToggle"),
  settingsBtn: document.querySelector("#settingsBtn"),
  settingsPanel: document.querySelector("#settingsPanel"),
  // Tab navigation
  tabDashboard: document.querySelector("#tabDashboard"),
  tabAdd: document.querySelector("#tabAdd"),
  tabAccounts: document.querySelector("#tabAccounts"),
  tabHistory: document.querySelector("#tabHistory"),
  tabInsights: document.querySelector("#tabInsights"),
  panelDashboard: document.querySelector("#panelDashboard"),
  panelAdd: document.querySelector("#panelAdd"),
  panelAccounts: document.querySelector("#panelAccounts"),
  panelHistory: document.querySelector("#panelHistory"),
  panelInsights: document.querySelector("#panelInsights"),
  // Dashboard
  todayTotal: document.querySelector("#todayTotal"),
  monthTotal: document.querySelector("#monthTotal"),
  savingsRate: document.querySelector("#savingsRate"),
  heroBalance: document.querySelector("#heroBalance"),
  heroBarFill: document.querySelector("#heroBarFill"),
  healthBadge: document.querySelector("#healthBadge"),
  healthBadgeText: document.querySelector("#healthBadgeText"),
  daysLeftLabel: document.querySelector("#daysLeftLabel"),
  heroOpening: document.querySelector("#heroOpening"),
  heroIncome: document.querySelector("#heroIncome"),
  heroSpent: document.querySelector("#heroSpent"),
  dailyAvgCard: document.querySelector("#dailyAvgCard"),
  incomeThisMonth: document.querySelector("#incomeThisMonth"),
  incomeNextMonth: document.querySelector("#incomeNextMonth"),
  incomeThisMonthName: document.querySelector("#incomeThisMonthName"),
  incomeNextMonthName: document.querySelector("#incomeNextMonthName"),
  txIncomeMonthGroup: document.querySelector("#txIncomeMonthGroup"),
  insightCarousel: document.querySelector("#insightCarousel"),
  insightTrack: document.querySelector("#insightTrack"),
  insightDots: document.querySelector("#insightDots"),
  budgetList: document.querySelector("#budgetList"),
  recentTransactions: document.querySelector("#recentTransactions"),
  adjustmentsSummary: document.querySelector("#adjustmentsSummary"),
  adjustmentsSummaryContent: document.querySelector("#adjustmentsSummaryContent"),
  addBudgetBtn: document.querySelector("#addBudgetBtn"),
  // Add Transaction
  quickAddInput: document.querySelector("#quickAddInput"),
  transactionForm: document.querySelector("#transactionForm"),
  txTypeDebit: document.querySelector("#txTypeDebit"),
  txTypeCredit: document.querySelector("#txTypeCredit"),
  txTypeTransfer: document.querySelector("#txTypeTransfer"),
  txSingleAccountGroup: document.querySelector("#txSingleAccountGroup"),
  txTransferAccountGroup: document.querySelector("#txTransferAccountGroup"),
  txAccount: document.querySelector("#txAccount"),
  txFromAccount: document.querySelector("#txFromAccount"),
  txToAccount: document.querySelector("#txToAccount"),
  txAmount: document.querySelector("#txAmount"),
  txDescription: document.querySelector("#txDescription"),
  txCategory: document.querySelector("#txCategory"),
  txCategoryGroup: document.querySelector("#txCategoryGroup"),
  txDate: document.querySelector("#txDate"),
  txRepeat: document.querySelector("#txRepeat"),
  composerMessage: document.querySelector("#composerMessage"),
  // Accounts
  accountsList: document.querySelector("#accountsList"),
  addAccountBtn: document.querySelector("#addAccountBtn"),
  // History
  searchInput: document.querySelector("#searchInput"),
  typeFilter: document.querySelector("#typeFilter"),
  accountFilter: document.querySelector("#accountFilter"),
  dateRangeStart: document.querySelector("#dateRangeStart"),
  dateRangeEnd: document.querySelector("#dateRangeEnd"),
  amountMin: document.querySelector("#amountMin"),
  amountMax: document.querySelector("#amountMax"),
  historyList: document.querySelector("#historyList"),
  filterSheetBtn: document.querySelector("#filterSheetBtn"),
  filterSheet: document.querySelector("#filterSheet"),
  // Insights
  categoryChart: document.querySelector("#categoryChart"),
  trendChart: document.querySelector("#trendChart"),
  incomeExpenseChart: document.querySelector("#incomeExpenseChart"),
  spendingHeatmap: document.querySelector("#spendingHeatmap"),
  insightsKpiStrip: document.querySelector("#insightsKpiStrip"),
  // FAB
  fabBtn: document.querySelector("#fabBtn"),
  // Onboarding
  onboardingOverlay: document.querySelector("#onboardingOverlay"),
  // Confirm modal
  confirmModal: document.querySelector("#confirmModal"),
  confirmTitle: document.querySelector("#confirmTitle"),
  confirmMessage: document.querySelector("#confirmMessage"),
  confirmYes: document.querySelector("#confirmYes"),
  confirmNo: document.querySelector("#confirmNo"),
  // Toast
  toast: document.querySelector("#toast"),
  // Account modal
  accountModal: document.querySelector("#accountModal"),
  accountModalTitle: document.querySelector("#accountModalTitle"),
  accountNameInput: document.querySelector("#accountNameInput"),
  accountTypeInput: document.querySelector("#accountTypeInput"),
  accountOpeningBalance: document.querySelector("#accountOpeningBalance"),
  accountOpeningDate: document.querySelector("#accountOpeningDate"),
  accountAlias: document.querySelector("#accountAlias"),
  accountArchivedField: document.querySelector("#accountArchivedField"),
  accountArchivedCheck: document.querySelector("#accountArchivedCheck"),
  accountModalMessage: document.querySelector("#accountModalMessage"),
  saveAccountBtn: document.querySelector("#saveAccountBtn"),
  editOpeningBalanceBtn: document.querySelector("#editOpeningBalanceBtn"),
  // Edit balance modal
  editBalanceModal: document.querySelector("#editBalanceModal"),
  editBalanceAccountName: document.querySelector("#editBalanceAccountName"),
  editBalanceCurrentAmt: document.querySelector("#editBalanceCurrentAmt"),
  editBalanceActual: document.querySelector("#editBalanceActual"),
  editBalanceReason: document.querySelector("#editBalanceReason"),
  editBalanceDate: document.querySelector("#editBalanceDate"),
  editBalanceMessage: document.querySelector("#editBalanceMessage"),
  saveBalanceBtn: document.querySelector("#saveBalanceBtn"),
  // Edit opening balance modal
  editOpeningBalanceModal: document.querySelector("#editOpeningBalanceModal"),
  editOpeningAccountName: document.querySelector("#editOpeningAccountName"),
  editOpeningCurrentAmt: document.querySelector("#editOpeningCurrentAmt"),
  editOpeningWarning: document.querySelector("#editOpeningWarning"),
  editOpeningNewBalance: document.querySelector("#editOpeningNewBalance"),
  editOpeningMessage: document.querySelector("#editOpeningMessage"),
  saveOpeningBalanceBtn: document.querySelector("#saveOpeningBalanceBtn"),
  createAdjustmentInsteadBtn: document.querySelector("#createAdjustmentInsteadBtn"),
  // Account activity modal
  accountActivityModal: document.querySelector("#accountActivityModal"),
  accountActivityTitle: document.querySelector("#accountActivityTitle"),
  accountActivityBalance: document.querySelector("#accountActivityBalance"),
  accountActivityList: document.querySelector("#accountActivityList"),
  activityEditDetailsBtn: document.querySelector("#activityEditDetailsBtn"),
  activityEditBalanceBtn: document.querySelector("#activityEditBalanceBtn"),
  // Budget modal
  budgetModal: document.querySelector("#budgetModal"),
  budgetCategory: document.querySelector("#budgetCategory"),
  budgetAmount: document.querySelector("#budgetAmount"),
  budgetModalMessage: document.querySelector("#budgetModalMessage"),
  saveBudgetBtn: document.querySelector("#saveBudgetBtn"),
  // Export/backup
  exportCsvBtn: document.querySelector("#exportCsvBtn"),
  exportJsonBtn: document.querySelector("#exportJsonBtn"),
  importJsonInput: document.querySelector("#importJsonInput"),
  syncNowBtn: document.querySelector("#syncNowBtn"),
};

// ── State ───────────────────────────────────────────────────────────────────
let currentUser = null;
let cloudUnsubscribe = null;
let isSyncing = false;
let installPrompt = null;
let cachedExpenses = [];
let cachedAccounts = [];
let cachedBudgets = [];
let cachedRecurring = [];
let cachedWaterRotations = [];
let editingWaterRotationId = null;
let postponingWaterRotationId = null;
let stopReminderLoop = null;
let editingAccountId = null;
let editingAdjustmentId = null;
let adjustmentTargetAccountId = null;
let activityViewAccountId = null;
let lastSelectedAccountId = null;
let confirmResolve = null;
let undoTimeout = null;
let undoTransactions = [];
let insightInterval = null;
let historyPageSize = 30;
let historyDisplayCount = 30;

// ── Widget Customization & Bottom Sheet State ─────────────────────────────
let _lastBalanceData = null;  // cached for bottom sheet
const _ALL_WIDGET_KEYS = [
  "balance", "insights", "accounts", "quick-stats", "category-breakdown",
  "budget", "recurring", "water-rotation", "weekly-recap", "monthly-recap", "recent-txns",
];
const _DEFAULT_ALL_ON = Object.fromEntries(_ALL_WIDGET_KEYS.map((k) => [k, true]));
const WIDGET_PRESETS = {
  minimal: { ..._DEFAULT_ALL_ON, insights: false, accounts: false, "category-breakdown": false, "monthly-recap": false, "recent-txns": false },
  balanced: { ..._DEFAULT_ALL_ON },
  custom:  null, // user-defined — stored separately
};
let _activeWidgetPreset = "balanced";
let _customWidgetConfig = { ..._DEFAULT_ALL_ON };

// ── Utility Functions ───────────────────────────────────────────────────────
function localDateKey(date = new Date()) {
  const year = date.getFullYear();
  const month = String(date.getMonth() + 1).padStart(2, "0");
  const day = String(date.getDate()).padStart(2, "0");
  return `${year}-${month}-${day}`;
}

function currentMonthKey() {
  return localDateKey().slice(0, 7);
}

function prevMonthKey() {
  const d = new Date();
  d.setMonth(d.getMonth() - 1);
  return `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, "0")}`;
}

function isDebitForMonth(item, monthKey) {
  if (normalizeType(item.type) !== "debit") return false;
  if (item.forNextMonth === true) {
    const d = new Date(monthKey + "-15");
    d.setMonth(d.getMonth() - 1);
    const prevKey = `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, "0")}`;
    return String(item.dateKey).startsWith(prevKey);
  }
  return String(item.dateKey).startsWith(monthKey);
}

function isCreditForMonth(item, monthKey) {
  if (normalizeType(item.type) !== "credit") return false;
  if (item.forNextMonth === true) {
    const d = new Date(monthKey + "-15");
    d.setMonth(d.getMonth() - 1);
    const prevKey = `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, "0")}`;
    return String(item.dateKey).startsWith(prevKey);
  }
  return String(item.dateKey).startsWith(monthKey);
}

let _moneyFmt = null;
let _moneyFmtLocale = null;
let _moneyFmtCurrency = null;

function formatMoney(amount) {
  if (_moneyFmtLocale !== appSettings.locale || _moneyFmtCurrency !== appSettings.currency) {
    _moneyFmtLocale = appSettings.locale;
    _moneyFmtCurrency = appSettings.currency;
    _moneyFmt = new Intl.NumberFormat(appSettings.locale, {
      style: "currency",
      currency: appSettings.currency,
      maximumFractionDigits: 2,
    });
  }
  return _moneyFmt.format(Number(amount || 0));
}

function formatDate(dateKey) {
  if (!dateKey) return "";
  const [year, month, day] = dateKey.split("-").map(Number);
  return new Intl.DateTimeFormat(appSettings.locale, {
    day: "2-digit",
    month: "short",
    year: "numeric",
  }).format(new Date(year, month - 1, day));
}

function formatDateGroup(dateKey) {
  const today = localDateKey();
  if (dateKey === today) return "Today";
  const yesterday = new Date();
  yesterday.setDate(yesterday.getDate() - 1);
  if (dateKey === localDateKey(yesterday)) return "Yesterday";
  return formatDate(dateKey);
}

function escapeHtml(value) {
  return String(value ?? "")
    .replaceAll("&", "&amp;")
    .replaceAll("<", "&lt;")
    .replaceAll(">", "&gt;")
    .replaceAll('"', "&quot;")
    .replaceAll("'", "&#039;");
}

const CATEGORY_COLORS = {
  Food: "#ef4444",
  Groceries: "#f59e0b",
  Bills: "#8b5cf6",
  Transport: "#06b6d4",
  Shopping: "#ec4899",
  Health: "#10b981",
  Entertainment: "#f97316",
  Education: "#3b82f6",
  Salary: "#22c55e",
  Income: "#34d399",
  Other: "#6b7280",
};
function getCategoryColor(category) {
  return CATEGORY_COLORS[category] || CATEGORY_COLORS.Other;
}

const EMPTY_STATE_ICONS = {
  transactions:
    '<svg xmlns="http://www.w3.org/2000/svg" width="40" height="40" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.2" stroke-linecap="round" stroke-linejoin="round"><rect x="2" y="3" width="20" height="18" rx="2"/><line x1="2" y1="9" x2="22" y2="9"/><line x1="9" y1="21" x2="9" y2="9"/></svg>',
  search:
    '<svg xmlns="http://www.w3.org/2000/svg" width="40" height="40" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.2" stroke-linecap="round" stroke-linejoin="round"><circle cx="11" cy="11" r="8"/><line x1="21" y1="21" x2="16.65" y2="16.65"/></svg>',
  accounts:
    '<svg xmlns="http://www.w3.org/2000/svg" width="40" height="40" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.2" stroke-linecap="round" stroke-linejoin="round"><path d="M21 12V7H5a2 2 0 0 1 0-4h14v4"/><path d="M3 5v14a2 2 0 0 0 2 2h16v-5"/><path d="M18 12a2 2 0 0 0 0 4h4v-4z"/></svg>',
  chart:
    '<svg xmlns="http://www.w3.org/2000/svg" width="40" height="40" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.2" stroke-linecap="round" stroke-linejoin="round"><line x1="18" y1="20" x2="18" y2="10"/><line x1="12" y1="20" x2="12" y2="4"/><line x1="6" y1="20" x2="6" y2="14"/></svg>',
  insights:
    '<svg xmlns="http://www.w3.org/2000/svg" width="40" height="40" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.2" stroke-linecap="round" stroke-linejoin="round"><circle cx="12" cy="12" r="10"/><line x1="12" y1="16" x2="12" y2="12"/><line x1="12" y1="8" x2="12.01" y2="8"/></svg>',
  recurring:
    '<svg xmlns="http://www.w3.org/2000/svg" width="40" height="40" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.2" stroke-linecap="round" stroke-linejoin="round"><polyline points="23 4 23 10 17 10"/><polyline points="1 20 1 14 7 14"/><path d="M3.51 9a9 9 0 0 1 14.85-3.36L23 10M1 14l4.64 4.36A9 9 0 0 0 20.49 15"/></svg>',
  activity:
    '<svg xmlns="http://www.w3.org/2000/svg" width="40" height="40" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.2" stroke-linecap="round" stroke-linejoin="round"><path d="M14 2H6a2 2 0 0 0-2 2v16a2 2 0 0 0 2 2h12a2 2 0 0 0 2-2V8z"/><polyline points="14 2 14 8 20 8"/><line x1="16" y1="13" x2="8" y2="13"/><line x1="16" y1="17" x2="8" y2="17"/></svg>',
};
function renderEmptyState(icon, text, { allowHtml = false } = {}) {
  const svg = EMPTY_STATE_ICONS[icon] || EMPTY_STATE_ICONS.transactions;
  const safeText = allowHtml ? text : escapeHtml(text);
  return `<div class="empty-state empty-state--unified">${svg}<p>${safeText}</p></div>`;
}

function showMessage(element, text, isError = false) {
  if (!element) return;
  element.textContent = text;
  element.classList.toggle("error", isError);
}

function setFieldError(fieldEl, errorEl, message) {
  if (errorEl) errorEl.textContent = message;
  if (fieldEl)
    fieldEl.classList.add(
      fieldEl.classList.contains("tx-amount-group")
        ? "tx-amount-group--error"
        : fieldEl.classList.contains("form-field")
          ? "form-field--error"
          : "tx-field--error"
    );
}

function clearFieldError(fieldEl, errorEl) {
  if (errorEl) errorEl.textContent = "";
  if (fieldEl) fieldEl.classList.remove("tx-field--error", "form-field--error", "tx-amount-group--error");
}

/**
 * Flash the hero card and trigger haptic after a transaction changes the balance.
 * Call AFTER refreshUI() so renderSummary's animateValue handles the number animation.
 * @param {"debit"|"credit"|"transfer"} txType — transaction type for flash color
 */
function notifyBalanceChange(txType = "debit") {
  const hero = document.querySelector(".balance-hero");
  if (hero) {
    const flashClass = txType === "credit" ? "balance-hero--flash-credit" : "balance-hero--flash-debit";
    hero.classList.remove("balance-hero--flash-debit", "balance-hero--flash-credit");
    // Force reflow so the animation restarts even if the same class is re-added
    void hero.offsetWidth;
    hero.classList.add(flashClass);
    hero.addEventListener("animationend", () => hero.classList.remove(flashClass), { once: true });
  }
  haptic("success");
  playSound("success");
}

/**
 * Show a toast notification.
 * @param {string} text — message text
 * @param {"info"|"success"|"error"|"warning"} [type="info"] — toast style
 * @param {number} [durationMs=2600] — auto-dismiss time (0 = manual dismiss only)
 * @param {{ onRetry?: Function, retryLabel?: string }} [opts] — optional retry action
 */
function showToast(text, type = "info", durationMs = 2600, opts = {}) {
  if (undoTimeout) {
    clearTimeout(undoTimeout);
    undoTransactions = [];
  }
  el.toast.className = "toast";
  el.toast.classList.add(`toast--${type}`);
  // Screen reader: use 'alert' for errors, 'status' for others
  el.toast.setAttribute("role", type === "error" ? "alert" : "status");
  el.toast.setAttribute("aria-live", type === "error" ? "assertive" : "polite");
  const icons = {
    success:
      '<svg width="18" height="18" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.5" stroke-linecap="round"><polyline points="20 6 9 17 4 12"/></svg>',
    error:
      '<svg width="18" height="18" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.5" stroke-linecap="round"><circle cx="12" cy="12" r="10"/><line x1="15" y1="9" x2="9" y2="15"/><line x1="9" y1="9" x2="15" y2="15"/></svg>',
    warning:
      '<svg width="18" height="18" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.5" stroke-linecap="round"><path d="M10.29 3.86L1.82 18a2 2 0 0 0 1.71 3h16.94a2 2 0 0 0 1.71-3L13.71 3.86a2 2 0 0 0-3.42 0z"/><line x1="12" y1="9" x2="12" y2="13"/><line x1="12" y1="17" x2="12.01" y2="17"/></svg>',
    info: '<svg width="18" height="18" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.5" stroke-linecap="round"><circle cx="12" cy="12" r="10"/><line x1="12" y1="16" x2="12" y2="12"/><line x1="12" y1="8" x2="12.01" y2="8"/></svg>',
  };

  // Build toast content
  let html = `<span class="toast__icon">${icons[type] || icons.info}</span><span class="toast__text">${escapeHtml(text)}</span>`;

  // Add retry button for error/warning toasts with a retry callback
  if (opts.onRetry && typeof opts.onRetry === "function") {
    const label = opts.retryLabel || "Retry";
    html += `<button class="toast__retry" aria-label="${escapeHtml(label)}">${escapeHtml(label)}</button>`;
  }

  // Add dismiss X for persistent toasts
  if (durationMs === 0 || (opts.onRetry && durationMs > 5000)) {
    html += `<button class="toast__close" aria-label="Dismiss">` +
      `<svg width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.5" stroke-linecap="round"><line x1="18" y1="6" x2="6" y2="18"/><line x1="6" y1="6" x2="18" y2="18"/></svg>` +
    `</button>`;
  }

  el.toast.innerHTML = html;
  el.toast.classList.remove("hidden");

  // Wire retry handler
  if (opts.onRetry) {
    const retryBtn = el.toast.querySelector(".toast__retry");
    if (retryBtn) {
      retryBtn.addEventListener("click", async () => {
        retryBtn.textContent = "Retrying...";
        retryBtn.disabled = true;
        try {
          await opts.onRetry();
          el.toast.classList.add("hidden");
          showToast("Done ✓", "success");
        } catch (err) {
          retryBtn.textContent = opts.retryLabel || "Retry";
          retryBtn.disabled = false;
        }
      }, { once: true });
    }
  }

  // Wire close handler
  const closeBtn = el.toast.querySelector(".toast__close");
  if (closeBtn) {
    closeBtn.addEventListener("click", () => el.toast.classList.add("hidden"), { once: true });
  }

  clearTimeout(showToast.timer);
  if (durationMs > 0) {
    showToast.timer = setTimeout(() => {
      el.toast.classList.add("hidden");
    }, durationMs);
  }
}

// ── Custom Confirm Modal ────────────────────────────────────────────────────
function showConfirm(title, message) {
  // Reject any previous pending confirm to prevent dangling promises
  if (confirmResolve) {
    confirmResolve(false);
    confirmResolve = null;
  }
  return new Promise((resolve) => {
    confirmResolve = resolve;
    el.confirmTitle.textContent = title;
    el.confirmMessage.textContent = message;
    el.confirmModal.classList.remove("hidden");
    document.body.classList.add("modal-open");
    el.confirmNo.focus();
  });
}

function handleConfirmYes() {
  el.confirmModal.classList.add("hidden");
  document.body.classList.remove("modal-open");
  if (confirmResolve) confirmResolve(true);
  confirmResolve = null;
}

function handleConfirmNo() {
  el.confirmModal.classList.add("hidden");
  document.body.classList.remove("modal-open");
  if (confirmResolve) confirmResolve(false);
  confirmResolve = null;
}

// ── Dark Mode ───────────────────────────────────────────────────────────────
async function initDarkMode() {
  const saved = await getSetting("darkMode");
  if (saved === "dark") {
    applyTheme("dark");
  } else if (saved === "light") {
    applyTheme("light");
  } else {
    const prefer = window.matchMedia("(prefers-color-scheme: dark)").matches;
    applyTheme(prefer ? "dark" : "light");
  }
}

function applyTheme(theme) {
  document.documentElement.setAttribute("data-theme", theme);
  const sunIcon = document.querySelector(".icon-sun");
  const moonIcon = document.querySelector(".icon-moon");
  if (sunIcon) sunIcon.style.display = theme === "dark" ? "none" : "";
  if (moonIcon) moonIcon.style.display = theme === "dark" ? "" : "none";
  const settingToggle = document.querySelector("#darkModeSettingToggle");
  if (settingToggle) settingToggle.checked = theme === "dark";
}

function toggleDarkMode() {
  const current = document.documentElement.getAttribute("data-theme");
  const next = current === "dark" ? "light" : "dark";
  applyTheme(next);
  putSetting("darkMode", next).catch(() => {});
}

// ── Display Name ────────────────────────────────────────────────────────────
let userName = "";

async function loadUserName() {
  userName = (await getSetting("userName")) || "";
  applyUserName();
}

function applyUserName() {
  const topbarGreeting = document.querySelector("#topbarGreeting");
  const topbarUsername = document.querySelector("#topbarUsername");
  const dashboardHello = document.querySelector("#dashboardHello");
  const dashboardAvatar = document.querySelector("#dashboardAvatar");
  const dashboardDate = document.querySelector("#dashboardDate");
  const dashboardGreetingSub = document.querySelector("#dashboardGreetingSub");
  const nameInput = document.querySelector("#displayNameInput");

  // Always display a name — fallback to email first part if no userName set
  const displayName = userName || (currentUser?.email ? currentUser.email.split("@")[0] : "");

  // Use Tanglish-aware positivity greeting with the display name
  const positiveGreet = getPositiveGreeting(displayName);
  const greeting = getTimeGreeting(); // fallback for topbar

  const greetingEl = document.querySelector("#dashboardGreeting");
  if (greetingEl) {
    greetingEl.classList.remove(
      "dashboard-greeting--morning",
      "dashboard-greeting--afternoon",
      "dashboard-greeting--evening"
    );
    const hour = new Date().getHours();
    greetingEl.classList.add(
      hour < 12
        ? "dashboard-greeting--morning"
        : hour < 17
          ? "dashboard-greeting--afternoon"
          : "dashboard-greeting--evening"
    );
  }
  if (displayName) {
    if (topbarGreeting) topbarGreeting.textContent = greeting;
    if (topbarUsername) topbarUsername.textContent = displayName;
    if (dashboardHello) dashboardHello.textContent = positiveGreet.fullGreeting || `${positiveGreet.text}, ${displayName}! ${positiveGreet.emoji}`;
    if (dashboardAvatar) dashboardAvatar.textContent = displayName.charAt(0).toUpperCase();
  } else {
    if (topbarGreeting) topbarGreeting.textContent = "My Expenses";
    if (topbarUsername) topbarUsername.textContent = "";
    if (dashboardHello) dashboardHello.textContent = `${positiveGreet.text}! ${positiveGreet.emoji}`;
    if (dashboardAvatar) dashboardAvatar.textContent = "U";
  }

  // Show Tanglish sub-greeting
  if (dashboardGreetingSub) {
    dashboardGreetingSub.textContent = positiveGreet.sub;
  }

  if (dashboardDate) {
    const dateStr = new Date().toLocaleDateString(appSettings.locale, {
      weekday: "long",
      day: "numeric",
      month: "long",
      year: "numeric",
    });
    const todayTxCount = cachedExpenses.filter((e) => !e.deleted && e.dateKey === localDateKey()).length;
    const contextHint = todayTxCount > 0 ? ` • ${todayTxCount} transaction${todayTxCount > 1 ? "s" : ""} today` : "";
    dashboardDate.textContent = dateStr + contextHint;
  }

  // Streak badge
  renderStreakBadge();

  // Daily quote
  renderDailyQuote();

  if (nameInput && !nameInput.dataset.touched) {
    nameInput.value = userName;
  }
}

function renderStreakBadge() {
  const badge = document.getElementById("streakBadge");
  const emojiEl = document.getElementById("streakEmoji");
  const textEl = document.getElementById("streakText");
  if (!badge) return;

  const { streak, isActiveToday } = calculateStreak(cachedExpenses || []);
  const display = getStreakDisplay(streak, isActiveToday);

  badge.className = `streak-badge streak-badge--${display.level}`;
  if (emojiEl) emojiEl.textContent = display.emoji;
  if (textEl) textEl.textContent = display.text;
}

function renderDailyQuote() {
  // Show quote in balance hero card motivation line
  const heroMotiv = document.getElementById("heroMotivation");
  if (heroMotiv) {
    const { quote } = getDailyQuote();
    heroMotiv.textContent = `"${quote}"`;
  }
  // Legacy: also fill old location if it exists
  const quoteEl = document.getElementById("dailyQuoteText");
  if (quoteEl) {
    const { quote } = getDailyQuote();
    quoteEl.textContent = quote;
  }
}

function getTimeGreeting() {
  const hour = new Date().getHours();
  if (hour < 12) return "Good morning";
  if (hour < 17) return "Good afternoon";
  return "Good evening";
}

async function saveUserName(name) {
  userName = name.trim();
  await putSetting("userName", userName);
  applyUserName();
  showToast(userName ? `Welcome, ${userName}!` : "Name cleared.");
}

// ── Tab Navigation ──────────────────────────────────────────────────────────
const tabs = [
  { btn: el.tabDashboard, panel: el.panelDashboard, key: "dashboard" },
  { btn: el.tabAdd, panel: el.panelAdd, key: "add" },
  { btn: el.tabAccounts, panel: el.panelAccounts, key: "accounts" },
  { btn: el.tabHistory, panel: el.panelHistory, key: "history" },
  { btn: el.tabInsights, panel: el.panelInsights, key: "insights" },
];

let currentTabIndex = 0;
function switchTab(key) {
  const prevIndex = currentTabIndex;
  const newIndex = tabs.findIndex((t) => t.key === key);
  currentTabIndex = newIndex >= 0 ? newIndex : 0;
  const isNavigation = prevIndex !== currentTabIndex;
  // Slide direction: navigating right (higher index) = content enters from right
  const slideClass = currentTabIndex > prevIndex ? "tab-panel--slide-right" : "tab-panel--slide-left";

  for (const tab of tabs) {
    const isActive = tab.key === key;
    tab.btn.classList.toggle("tab-nav__btn--active", isActive);
    tab.btn.setAttribute("aria-selected", String(isActive));
    if (isActive && tab.panel.hidden) {
      tab.panel.hidden = false;
      tab.panel.classList.add("tab-panel--active");
      // Apply directional slide animation only during actual navigation
      tab.panel.classList.remove("tab-panel--slide-left", "tab-panel--slide-right");
      if (isNavigation) {
        tab.panel.classList.add(slideClass);
        tab.panel.addEventListener("animationend", () => {
          // Remove animation class so transform:none from --active takes effect
          // (prevents containing-block issues for fixed-position children)
          tab.panel.classList.remove(slideClass);
        }, { once: true });
      }
      // Reposition insights subtab indicator when panel becomes visible
      if (tab.key === "insights") {
        requestAnimationFrame(() => {
          const activeSubtab = document.querySelector(".insights-subtab.active");
          if (activeSubtab) updateSubtabIndicator(activeSubtab);
        });
      }
    } else if (!isActive) {
      tab.panel.classList.remove("tab-panel--active", "tab-panel--slide-left", "tab-panel--slide-right");
      tab.panel.hidden = true;
    }
  }
  // Scroll to top on tab navigation for a fresh view
  if (isNavigation) window.scrollTo({ top: 0, behavior: "instant" });
  if (key === "dashboard" && isNavigation) {
    const todayVal = Number(el.todayTotal?._lastVal) || 0;
    const monthVal = Number(el.monthTotal?._lastVal) || 0;
    const heroVal = Number(el.heroBalance?._lastVal) || 0;
    if (todayVal) animateValue(el.todayTotal, 0, todayVal);
    if (monthVal) animateValue(el.monthTotal, 0, monthVal);
    if (heroVal) animateValue(el.heroBalance, 0, heroVal);
  }
  if (el.fabBtn) {
    el.fabBtn.classList.toggle("fab--hidden", key === "add");
  }
  putSetting("lastTab", key).catch(() => {});
  trackScreen(key);
}

async function restoreLastTab() {
  const last = await getSetting("lastTab");
  if (last && tabs.some((t) => t.key === last)) {
    switchTab(last);
  }
}

// ── Network & Sync Badges ───────────────────────────────────────────────────
function setNetworkBadge() {
  const online = navigator.onLine;
  el.networkBadge.textContent = online ? "Online" : "Offline";
  el.networkBadge.classList.toggle("offline", !online);
}

function formatSyncTime(date) {
  const now = new Date();
  const isToday = date.toDateString() === now.toDateString();
  const time = date.toLocaleTimeString(appSettings.locale, { hour: "2-digit", minute: "2-digit" });
  if (isToday) return `Synced ${time}`;
  const dateStr = date.toLocaleDateString(appSettings.locale, { day: "numeric", month: "short" });
  return `Synced ${dateStr}, ${time}`;
}

function updateLastSynced() {
  const now = new Date();
  el.lastSyncedTime.textContent = formatSyncTime(now);
  putSetting("lastSyncedTime", now.toISOString()).catch(() => {});
}

async function restoreLastSynced() {
  const saved = await getSetting("lastSyncedTime");
  if (saved) {
    el.lastSyncedTime.textContent = formatSyncTime(new Date(saved));
  }
}

// ── Balance Helpers ─────────────────────────────────────────────────────────
const balanceCache = new Map();

function getAccountBalance(accountId) {
  if (balanceCache.has(accountId)) return balanceCache.get(accountId);
  const account = cachedAccounts.find((a) => a.id === accountId);
  const balance = calculateAccountBalance(account, cachedExpenses);
  balanceCache.set(accountId, balance);
  return balance;
}

function getTotalBalance() {
  return calculateTotalAvailableBalance(cachedAccounts, cachedExpenses);
}

let cachedVisibleExpenses = [];
let freshStartEnabled = true; // default: only show current year
let showingArchivedData = false; // temporary toggle to peek at old data

function getVisibleExpenses() {
  return cachedVisibleExpenses;
}

/** Get ALL non-deleted expenses (bypasses Fresh Start filter). Used by smart engines. */
function getAllVisibleExpenses() {
  return cachedExpenses
    .filter((expense) => !expense.deleted)
    .sort((a, b) => String(b.occurredAt).localeCompare(String(a.occurredAt)));
}

function recomputeVisibleExpenses() {
  const all = cachedExpenses
    .filter((expense) => !expense.deleted)
    .sort((a, b) => String(b.occurredAt).localeCompare(String(a.occurredAt)));

  if (freshStartEnabled && !showingArchivedData) {
    const currentYearPrefix = `${new Date().getFullYear()}-`;
    cachedVisibleExpenses = all.filter((e) => String(e.dateKey).startsWith(currentYearPrefix));
  } else {
    cachedVisibleExpenses = all;
  }
}

// ── Insights Sub-tab Navigation ─────────────────────────────────────────────
let activeInsightsTab = "analysis";

function updateSubtabIndicator(activeBtn) {
  const indicator = document.querySelector(".insights-subtab-indicator");
  if (!indicator || !activeBtn) return;
  // Skip if panel is hidden (offsetWidth would be 0)
  if (!activeBtn.offsetWidth) return;
  const nav = activeBtn.parentElement;
  const navPad = parseFloat(getComputedStyle(nav).paddingLeft) || 3;

  // First positioning — appear instantly, no transition animation
  const isFirstShow = !indicator.dataset.positioned;
  if (isFirstShow) {
    indicator.style.transition = "none";
    indicator.dataset.positioned = "1";
  }

  indicator.style.width = `${activeBtn.offsetWidth}px`;
  indicator.style.transform = `translateX(${activeBtn.offsetLeft - navPad}px)`;

  if (isFirstShow) {
    // Force reflow then re-enable transition for future moves
    indicator.offsetHeight;
    indicator.style.transition = "";
  }
}

function initInsightsSubtabs() {
  const subtabs = document.querySelectorAll(".insights-subtab");
  const panels = document.querySelectorAll(".insights-tab-content");

  // Set initial indicator position
  const initialActive = document.querySelector(".insights-subtab.active");
  if (initialActive) {
    requestAnimationFrame(() => {
      requestAnimationFrame(() => {
        updateSubtabIndicator(initialActive);
      });
    });
  }

  subtabs.forEach((btn) => {
    btn.addEventListener("click", () => {
      const key = btn.dataset.insightsTab;
      if (key === activeInsightsTab) return;
      activeInsightsTab = key;

      subtabs.forEach((t) => {
        t.classList.toggle("active", t.dataset.insightsTab === key);
        t.setAttribute("aria-selected", String(t.dataset.insightsTab === key));
      });
      // Remove active from all panels first, then force reflow before
      // adding active to the target — this restarts the CSS animation
      panels.forEach((p) => p.classList.remove("active"));
      const targetPanel = [...panels].find((p) => p.dataset.insightsPanel === key);
      if (targetPanel) {
        void targetPanel.offsetHeight; // force reflow to restart animation
        targetPanel.classList.add("active");
      }

      updateSubtabIndicator(btn);
      renderInsightsForTab(key);
    });
  });

  // Reposition indicator on resize
  window.addEventListener("resize", () => {
    const active = document.querySelector(".insights-subtab.active");
    if (active) updateSubtabIndicator(active);
  });
}

function renderInsightsForTab(tab) {
  switch (tab) {
    case "overview":
      renderCategories();
      renderInsights();
      break;
    case "daily":
      renderDailySummary();
      break;
    case "trends":
      renderMonthPace();
      renderTrendChart();
      renderDailySpendingChart();
      renderIncomeExpenseChart();
      break;
    case "analysis":
      renderSpendingHeatmap();
      renderSpendingAnalysis();
      break;
  }
}

// ── Insights KPI Strip ──────────────────────────────────────────────────────
function renderInsightsKpi() {
  const visible = getVisibleExpenses();
  const month = currentMonthKey();

  const monthExpense = visible
    .filter((item) => isDebitForMonth(item, month))
    .reduce((sum, item) => sum + Number(item.amount), 0);

  // Effective income — matches Dashboard hero card logic
  // Use all expenses (bypass Fresh Start) for cross-year carry-forward
  const prevMo = prevMonthKey();
  const allForIncome = getAllVisibleExpenses();
  const forNextItems = allForIncome
    .filter((item) => normalizeType(item.type) === "credit" && item.forNextMonth === true && String(item.dateKey).startsWith(prevMo));
  const forNextCredits = forNextItems.reduce((sum, item) => sum + Number(item.amount), 0);
  const forNextDates = new Set(forNextItems.map((item) => item.dateKey));
  const sameDateDebits = allForIncome
    .filter((item) => normalizeType(item.type) === "debit" && forNextDates.has(item.dateKey))
    .reduce((sum, item) => sum + Number(item.amount), 0);
  const effectiveCarryForward = Math.max(0, forNextCredits - sameDateDebits);
  const thisMonthCredits = visible
    .filter((item) => normalizeType(item.type) === "credit" && String(item.dateKey).startsWith(month) && !item.forNextMonth)
    .reduce((sum, item) => sum + Number(item.amount), 0);
  const monthIncome = effectiveCarryForward + thisMonthCredits;

  // Left per day: (income - spent) / remaining days
  const now = new Date();
  const dayOfMonth = now.getDate();
  const daysInMonth = new Date(now.getFullYear(), now.getMonth() + 1, 0).getDate();
  const remainingDays = daysInMonth - dayOfMonth;
  const surplus = monthIncome - monthExpense;
  const leftPerDay = remainingDays > 0 ? surplus / remainingDays : surplus;

  // Savings
  const savingsRate = monthIncome > 0 ? Math.round((surplus / monthIncome) * 100) : 0;

  // Spent progress bar ratio
  const spentRatio = monthIncome > 0 ? Math.min((monthExpense / monthIncome) * 100, 100) : 0;
  const barClass = spentRatio > 90 ? "kpi-progress__fill--danger" : spentRatio > 70 ? "kpi-progress__fill--warning" : "";

  // ── Update DOM ──
  const kpiSpent = document.querySelector("#kpiMonthSpent");
  const kpiSpentCtx = document.querySelector("#kpiSpentContext");
  const kpiIncome = document.querySelector("#kpiMonthIncome");
  const kpiLeftPerDay = document.querySelector("#kpiLeftPerDay");
  const kpiSavings = document.querySelector("#kpiSavings");
  const kpiSavingsRate = document.querySelector("#kpiSavingsRate");
  const kpiSpentBar = document.querySelector("#kpiSpentBar");

  if (kpiSpent) kpiSpent.textContent = formatMoney(monthExpense);
  if (kpiSpentCtx) kpiSpentCtx.textContent = `Day ${dayOfMonth} of ${daysInMonth}`;
  if (kpiIncome) kpiIncome.textContent = formatMoney(monthIncome);

  if (kpiLeftPerDay) {
    kpiLeftPerDay.textContent = formatMoney(Math.max(0, leftPerDay));
    kpiLeftPerDay.className = leftPerDay < 0
      ? "insights-kpi-strip__value insights-kpi-strip__value--danger"
      : "insights-kpi-strip__value insights-kpi-strip__value--success";
  }

  if (kpiSavings) {
    kpiSavings.textContent = formatMoney(Math.abs(surplus));
    kpiSavings.className = surplus >= 0
      ? "insights-kpi-strip__value insights-kpi-strip__value--success"
      : "insights-kpi-strip__value insights-kpi-strip__value--danger";
  }
  if (kpiSavingsRate) {
    kpiSavingsRate.textContent = surplus >= 0
      ? `${savingsRate}% saved`
      : `over by ${Math.abs(savingsRate)}%`;
  }

  if (kpiSpentBar) {
    kpiSpentBar.style.width = `${spentRatio}%`;
    kpiSpentBar.className = `kpi-progress__fill ${barClass}`;
  }

  // ── Short Motivational Summary ──
  const summaryEl = document.querySelector("#kpiInsightSummary");
  if (summaryEl) {
    let line = "";

    if (monthIncome > 0 && surplus > 0) {
      const icon = savingsRate >= 80 ? "🏆" : savingsRate >= 50 ? "🔥" : "💪";
      line = `<span class="kpi-summary__line kpi-summary__line--good">${icon} <strong>${savingsRate}% saved</strong> · On track to save <strong>${escapeHtml(formatMoney(surplus))}</strong> this month</span>`;
    } else if (monthIncome > 0 && surplus <= 0) {
      line = `<span class="kpi-summary__line kpi-summary__line--warn">⚡ Over by <strong>${escapeHtml(formatMoney(Math.abs(surplus)))}</strong> · ${remainingDays} days left to recover</span>`;
    } else if (monthExpense === 0) {
      line = `<span class="kpi-summary__line kpi-summary__line--good">✨ <strong>100% saved</strong> so far — great start!</span>`;
    }

    summaryEl.innerHTML = line;
  }
}

// ── Quick Add Income Sheet ─────────────────────────────────────────────────
function openIncomeSheet() {
  const sheet = document.querySelector("#incomeSheet");
  if (!sheet) return;

  // Populate account dropdown
  const select = document.querySelector("#incomeSheetAccount");
  if (select) {
    const activeAccounts = cachedAccounts.filter((a) => !a.deleted && a.status !== "closed");
    select.innerHTML = activeAccounts
      .map((a) => `<option value="${a.id}"${a.id === (lastSelectedAccountId || defaultAccountId) ? " selected" : ""}>${escapeHtml(a.name)}</option>`)
      .join("");
  }

  // Reset form
  const amountInput = document.querySelector("#incomeSheetAmount");
  const descInput = document.querySelector("#incomeSheetDesc");
  if (amountInput) amountInput.value = "";
  if (descInput) descInput.value = "";

  sheet.classList.remove("hidden");
  requestAnimationFrame(() => sheet.classList.add("open"));
  if (amountInput) setTimeout(() => amountInput.focus(), 300);
}

function closeIncomeSheet() {
  const sheet = document.querySelector("#incomeSheet");
  if (!sheet) return;
  sheet.classList.remove("open");
  setTimeout(() => sheet.classList.add("hidden"), 300);
}

async function saveQuickIncome() {
  const saveBtn = document.querySelector("#incomeSheetSave");
  const amountInput = document.querySelector("#incomeSheetAmount");
  const descInput = document.querySelector("#incomeSheetDesc");
  const accountSelect = document.querySelector("#incomeSheetAccount");

  const amount = parseFloat(amountInput?.value);
  if (!amount || amount <= 0) {
    showToast("Please enter a valid amount.", "warning");
    if (amountInput) amountInput.focus();
    return;
  }

  const accountId = accountSelect?.value;
  if (!accountId) {
    showToast("Please select an account.", "warning");
    return;
  }

  if (saveBtn) saveBtn.disabled = true;
  try {
    const description = descInput?.value.trim() || "Income";
    const dateKey = localDateKey();
    const now = new Date().toISOString();

    const transaction = {
      id: crypto.randomUUID(),
      type: "credit",
      amount,
      accountId,
      fromAccountId: null,
      toAccountId: accountId,
      category: "Salary",
      description,
      dateKey,
      occurredAt: `${dateKey}T${now.slice(11, 23)}Z`,
      createdAt: now,
      updatedAt: now,
      deleted: false,
      syncStatus: "pending",
      lastSyncError: "",
    };

    await putExpense(transaction);
    logAudit("expense", transaction.id, "create", null, transaction);
    lastSelectedAccountId = accountId;

    closeIncomeSheet();
    await refreshUI();
    notifyBalanceChange("credit");
    showToast("Income added ✓");
    syncPendingRecords();
  } catch (error) {
    reportError(error, "saveQuickIncome");
    showToast("Failed to save income. Please try again.", "error");
  } finally {
    if (saveBtn) saveBtn.disabled = false;
  }
}

function initIncomeSheet() {
  const card = document.querySelector("#incomeKpiCard");
  if (card) {
    card.addEventListener("click", openIncomeSheet);
    card.addEventListener("keydown", (e) => { if (e.key === "Enter" || e.key === " ") openIncomeSheet(); });
  }

  document.querySelectorAll('[data-action="close-income-sheet"]').forEach((btn) => {
    btn.addEventListener("click", closeIncomeSheet);
  });

  const saveBtn = document.querySelector("#incomeSheetSave");
  if (saveBtn) saveBtn.addEventListener("click", saveQuickIncome);

  // Enter key in amount field saves
  const amountInput = document.querySelector("#incomeSheetAmount");
  if (amountInput) {
    amountInput.addEventListener("keydown", (e) => {
      if (e.key === "Enter") saveQuickIncome();
    });
  }
}

// ── Main Refresh ────────────────────────────────────────────────────────────
async function refreshUI() {
  [cachedExpenses, cachedAccounts, cachedBudgets, cachedRecurring, cachedWaterRotations] = await Promise.all([
    getAllExpenses(),
    getAllAccounts(),
    getAllBudgets(),
    getAllRecurring(),
    getAllWaterRotations(),
  ]);
  balanceCache.clear();
  recomputeVisibleExpenses();
  renderSummary();
  renderMotivation();
  renderWeeklyRecap();
  renderMonthlyRecap();
  renderYearWrapupBanner();
  renderSmartStartBanner();
  renderInstallBanner();
  renderBudgets();
  tryAutoGenerateBudgets(); // auto-set smart budgets if none exist
  renderRecurring();
  renderWaterRotations();
  // Schedule exact-time background notifications for today's water reminders
  const activeRotations = cachedWaterRotations.filter((r) => r.active && !r.deleted);
  if (activeRotations.length) {
    const { scheduled, nextReminderTime } = scheduleExactReminders(activeRotations);
    if (scheduled > 0 && nextReminderTime) {
      console.log(`[Reminder] ✅ ${scheduled} timer(s) scheduled, next at ${nextReminderTime}`);
    }
  }
  renderRecentTransactions();
  renderInsightsKpi();
  renderInsightsForTab(activeInsightsTab);
  renderHistory();
  renderSyncState();
  renderAccounts();
  renderAdjustmentsSummary();
  populateAccountDropdowns();
  applyUserName();
  renderSpecialDayBanner();

  // ── Milestone Checking (Positivity Engine) ──────────────────────────────
  checkAndCelebrateMilestones();
}

let _milestoneCheckInProgress = false;
async function checkAndCelebrateMilestones() {
  if (_milestoneCheckInProgress) return;
  _milestoneCheckInProgress = true;
  try {
    const expenses = cachedExpenses.filter((e) => !e.deleted);
    const { streak, isActiveToday } = calculateStreak(expenses);
    const today = localDateKey();
    const month = currentMonthKey();

    const monthExpensesMs = expenses.filter((e) => normalizeType(e.type) === "debit" && String(e.dateKey).startsWith(month));
    const monthIncomeMs = expenses.filter((e) => normalizeType(e.type) === "credit" && String(e.dateKey).startsWith(month));
    const heroSpentMs = monthExpensesMs.reduce((s, e) => s + (Number(e.amount) || 0), 0);
    const heroIncomeMs = monthIncomeMs.reduce((s, e) => s + (Number(e.amount) || 0), 0);
    const savingsRate = heroIncomeMs > 0 ? Math.round(((heroIncomeMs - heroSpentMs) / heroIncomeMs) * 100) : 0;
    const totalBudgetMs = (cachedBudgets || []).reduce((s, b) => s + Number(b.amount || 0), 0);
    const underBudgetMonth = totalBudgetMs > 0 && heroSpentMs <= totalBudgetMs && new Date().getDate() >= 28;

    // No-spend streak (start from yesterday — today isn't over yet)
    let noSpendStreak = 0;
    const d = new Date();
    d.setDate(d.getDate() - 1);
    while (noSpendStreak < 30) {
      const dk = `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, "0")}-${String(d.getDate()).padStart(2, "0")}`;
      const hasSpend = expenses.some((e) => normalizeType(e.type) === "debit" && e.dateKey === dk);
      if (hasSpend) break;
      noSpendStreak++;
      d.setDate(d.getDate() - 1);
    }

    // Max entries in a single day
    const entriesByDay = {};
    expenses.forEach((e) => { entriesByDay[e.dateKey] = (entriesByDay[e.dateKey] || 0) + 1; });
    const maxEntriesInDay = Math.max(0, ...Object.values(entriesByDay));

    const stats = {
      totalEntries: expenses.length,
      streak,
      savingsRate,
      underBudgetMonth,
      noSpendStreak,
      maxEntriesInDay,
    };

    // Load already earned milestones
    const earnedRaw = (await getSetting("earnedMilestones")) || [];
    const earned = new Set(earnedRaw);

    const newMilestones = checkMilestones(stats, earned);

    if (newMilestones.length > 0) {
      // Celebrate each new milestone
      const bigMilestones = new Set(["month_streak", "quarter_streak", "five_hundred", "thousand", "savings_50", "no_spend_7"]);
      for (const m of newMilestones) {
        earned.add(m.id);
        // Show milestone toast with confetti + special milestone styling
        showToast(`${m.emoji} Achievement: ${m.title} — ${m.description}`, "success");
        el.toast.classList.add("toast--milestone");
        // Big milestones get emoji rain + extra confetti
        if (bigMilestones.has(m.id)) {
          emojiRain(m.emoji, 15);
          miniConfetti(document.querySelector("#dashboardGreeting"), 40);
          playSound("celebrate");
        } else {
          miniConfetti(document.querySelector("#dashboardGreeting"), 25);
          playSound("pop");
        }
      }
      // Persist earned milestones
      await putSetting("earnedMilestones", [...earned]);
    }
  } catch (err) {
    console.warn("[Positivity] milestone check error:", err);
  } finally {
    _milestoneCheckInProgress = false;
  }
}

// ── Summary Cards ───────────────────────────────────────────────────────────
function renderSummary() {
  const visible = getVisibleExpenses();
  const today = localDateKey();
  const month = currentMonthKey();
  const prevMo = prevMonthKey();

  const todayExpense = visible
    .filter((item) => normalizeType(item.type) === "debit" && item.dateKey === today)
    .reduce((sum, item) => sum + Number(item.amount), 0);

  // Budget-attributed (forNextMonth-aware) — used for insights, stats, savings
  const monthExpense = visible
    .filter((item) => isDebitForMonth(item, month))
    .reduce((sum, item) => sum + Number(item.amount), 0);
  const monthIncome = visible
    .filter((item) => isCreditForMonth(item, month))
    .reduce((sum, item) => sum + Number(item.amount), 0);

  // Hero card: effective income (forNextMonth salary minus prev month deficit)
  const heroSpent = visible
    .filter((item) => normalizeType(item.type) === "debit" && String(item.dateKey).startsWith(month))
    .reduce((sum, item) => sum + Number(item.amount), 0);

  // forNextMonth items may be from previous year (Dec→Jan carry-forward)
  // so we bypass Fresh Start filter to find them
  const allExpenses = getAllVisibleExpenses();
  const forNextItems = allExpenses
    .filter((item) => normalizeType(item.type) === "credit" && item.forNextMonth === true && String(item.dateKey).startsWith(prevMo));
  const forNextCredits = forNextItems.reduce((sum, item) => sum + Number(item.amount), 0);
  const forNextDates = new Set(forNextItems.map((item) => item.dateKey));
  const sameDateDebits = allExpenses
    .filter((item) => normalizeType(item.type) === "debit" && forNextDates.has(item.dateKey))
    .reduce((sum, item) => sum + Number(item.amount), 0);
  const effectiveCarryForward = Math.max(0, forNextCredits - sameDateDebits);

  const thisMonthCredits = visible
    .filter((item) => normalizeType(item.type) === "credit" && String(item.dateKey).startsWith(month) && !item.forNextMonth)
    .reduce((sum, item) => sum + Number(item.amount), 0);
  const heroIncome = effectiveCarryForward + thisMonthCredits;

  const dayOfMonth = new Date().getDate();
  const avgDaily = dayOfMonth > 0 ? heroSpent / dayOfMonth : 0;

  // Savings = Income - Spent (straightforward)
  const savings = heroIncome > 0 ? Math.round(((heroIncome - heroSpent) / heroIncome) * 100) : 0;
  const savingsSurplus = heroIncome - heroSpent;

  // Quick stat tiles (animated)
  el.todayTotal._formatter = formatMoney;
  el.monthTotal._formatter = formatMoney;

  const prevToday = Number(el.todayTotal._lastVal) || 0;
  const prevMonth = Number(el.monthTotal._lastVal) || 0;

  animateValue(el.todayTotal, prevToday, todayExpense);
  animateValue(el.monthTotal, prevMonth, heroSpent);

  el.todayTotal._lastVal = todayExpense;
  el.monthTotal._lastVal = heroSpent;

  if (el.dailyAvgCard) {
    el.dailyAvgCard._formatter = formatMoney;
    const prevAvg = Number(el.dailyAvgCard._lastVal) || 0;
    animateValue(el.dailyAvgCard, prevAvg, avgDaily);
    el.dailyAvgCard._lastVal = avgDaily;
  }
  if (el.savingsRate) {
    el.savingsRate._formatter = (v) => `${Math.round(v)}%`;
    const prevSav = Number(el.savingsRate._lastVal) || 0;
    animateValue(el.savingsRate, prevSav, savings);
    el.savingsRate._lastVal = savings;
    el.savingsRate.style.color = savings < 0 ? "var(--color-danger)" : "";
  }
  const savSub = document.getElementById("savingsSub");
  if (savSub) {
    const posMsg = getPositiveSavingsMessage(savings, savingsSurplus, heroIncome);
    savSub.textContent = `${posMsg.emoji} ${posMsg.text}`;
    savSub.style.color = posMsg.color || "";
    savSub.classList.add("savings-positive");
    // Remove animation class after it completes so it can replay on next update
    setTimeout(() => savSub.classList.remove("savings-positive"), 600);
  }

  // Positive "today" message in today's stat tile
  const todayTile = el.todayTotal?.closest?.(".stat-tile");
  if (todayTile) {
    const todayMsg = getTodayMessage(todayExpense, avgDaily);
    let todaySub = todayTile.querySelector(".stat-tile__positive");
    if (!todaySub) {
      todaySub = document.createElement("span");
      todaySub.className = "stat-tile__positive dashboard-greeting__sub";
      todaySub.style.fontSize = "0.65rem";
      todayTile.appendChild(todaySub);
    }
    todaySub.textContent = `${todayMsg.emoji} ${todayMsg.text}`;
    if (todayExpense === 0) todayTile.classList.add("stat-tile--no-spend");
    else todayTile.classList.remove("stat-tile--no-spend");
  }

  // Balance Hero Card
  const available = getTotalBalance();
  const pool = available + heroSpent;
  const pct = pool > 0 ? Math.max(0, Math.min(100, Math.round((available / pool) * 100))) : 100;

  if (el.heroBalance) {
    el.heroBalance._formatter = formatMoney;
    const prevBal = Number(el.heroBalance._lastVal) || 0;
    animateValue(el.heroBalance, prevBal, available);
    el.heroBalance._lastVal = available;
  }
  const activeAccounts = cachedAccounts.filter((a) => !a.archived);
  const nonDeleted = cachedExpenses.filter((e) => !e.deleted);
  const perAccountOpenings = activeAccounts.map((acc) => {
    const accBalance = calculateAccountBalance(acc, nonDeleted);
    const thisMonthNet = nonDeleted.reduce((sum, e) => {
      if (!String(e.dateKey).startsWith(month)) return sum;
      const t = normalizeType(e.type);
      if (t === "credit" && (e.accountId === acc.id || e.toAccountId === acc.id)) return sum + Number(e.amount);
      if (t === "debit" && (e.accountId === acc.id || e.fromAccountId === acc.id)) return sum - Number(e.amount);
      if (t === "transfer") {
        if (e.fromAccountId === acc.id) return sum - Number(e.amount);
        if (e.toAccountId === acc.id) return sum + Number(e.amount);
      }
      if (t === "adjustment" && e.accountId === acc.id) return sum + Number(e.balanceEffect || 0);
      return sum;
    }, 0);
    return { acc, opening: accBalance - thisMonthNet };
  });
  const openingBalance = perAccountOpenings.reduce((sum, p) => sum + p.opening, 0);
  if (el.heroOpening) {
    el.heroOpening._formatter = formatMoney;
    const prevOpen = Number(el.heroOpening._lastVal) || 0;
    animateValue(el.heroOpening, prevOpen, openingBalance);
    el.heroOpening._lastVal = openingBalance;
    el.heroOpening.style.color = openingBalance < 0 ? "var(--color-danger)" : "";
  }
  const openingSub = document.getElementById("heroOpeningSub");
  if (openingSub) {
    openingSub.innerHTML = perAccountOpenings
      .map((p) => `<span class="opening-acct${p.opening < 0 ? " opening-acct--neg" : ""}">${escapeHtml(p.acc.name)} ${formatMoney(p.opening)}</span>`)
      .join("");
  }
  if (el.heroIncome) {
    el.heroIncome._formatter = formatMoney;
    const prevInc = Number(el.heroIncome._lastVal) || 0;
    animateValue(el.heroIncome, prevInc, heroIncome);
    el.heroIncome._lastVal = heroIncome;
  }
  if (el.heroSpent) {
    el.heroSpent._formatter = formatMoney;
    const prevSpent = Number(el.heroSpent._lastVal) || 0;
    animateValue(el.heroSpent, prevSpent, heroSpent);
    el.heroSpent._lastVal = heroSpent;
  }

  // Month-day progress bar + days remaining
  const now = new Date();
  const totalDays = new Date(now.getFullYear(), now.getMonth() + 1, 0).getDate();
  const currentDay = now.getDate();
  const daysLeft = totalDays - currentDay;
  const dayPct = Math.round((currentDay / totalDays) * 100);

  if (el.heroBarFill) {
    el.heroBarFill.style.width = `${dayPct}%`;
    const barCls = dayPct <= 50 ? "hero-bar--healthy" : dayPct <= 80 ? "hero-bar--caution" : "hero-bar--danger";
    el.heroBarFill.className = `balance-hero__bar-fill ${barCls}`;
  }

  // Health badge
  if (el.healthBadge && el.healthBadgeText) {
    let badge, cls;
    if (pct > 60) { badge = "Healthy"; cls = "healthy"; }
    else if (pct > 30) { badge = "On Track"; cls = "ontrack"; }
    else if (pct > 10) { badge = "Watch It"; cls = "caution"; }
    else { badge = "Low"; cls = "danger"; }
    el.healthBadgeText.textContent = badge;
    el.healthBadge.className = `balance-status-badge balance-status-badge--${cls}`;
  }

  if (el.daysLeftLabel) {
    if (daysLeft === 0) {
      el.daysLeftLabel.textContent = "Last day of the month";
    } else {
      el.daysLeftLabel.textContent = `Day ${currentDay} of ${totalDays} · ${daysLeft} day${daysLeft > 1 ? "s" : ""} left`;
    }
  }

  // Cache balance data for bottom sheet progressive disclosure
  _lastBalanceData = { openingBalance, heroIncome, heroSpent, available, perAccountOpenings };

  // Dashboard accounts summary card
  const dashAccTitle = document.getElementById("dashAccountsTitle");
  const dashAccSub = document.getElementById("dashAccountsSub");
  if (dashAccTitle && dashAccSub) {
    const active = cachedAccounts.filter((a) => !a.archived);
    const count = active.length;
    dashAccTitle.textContent = `${count} Account${count !== 1 ? "s" : ""}`;
    if (count === 0) {
      dashAccSub.textContent = "Tap to add your first account";
    } else {
      const names = active.map((a) => a.name).join(", ");
      const total = active.reduce((s, a) => s + getAccountBalance(a.id), 0);
      dashAccSub.textContent = `${names} · ${formatMoney(total)}`;
    }
  }
}

// ══════════════════════════════════════════════════════════════════════════════
//  BOTTOM SHEET SYSTEM — Progressive Disclosure
// ══════════════════════════════════════════════════════════════════════════════

function openBottomSheet(sheetId) {
  const sheet = document.getElementById(sheetId);
  const overlay = document.getElementById(sheetId.replace("Sheet", "SheetOverlay"));
  if (!sheet || !overlay) return;

  overlay.classList.add("bottom-sheet-overlay--active");
  sheet.classList.add("bottom-sheet--active");
  document.body.style.overflow = "hidden";

  // Close on overlay tap
  const closeHandler = () => closeBottomSheet(sheetId);
  overlay._closeHandler = closeHandler;
  overlay.addEventListener("click", closeHandler);

  // Close on Escape key
  const escHandler = (e) => { if (e.key === "Escape") closeBottomSheet(sheetId); };
  sheet._escHandler = escHandler;
  document.addEventListener("keydown", escHandler);
}

function closeBottomSheet(sheetId) {
  const sheet = document.getElementById(sheetId);
  const overlay = document.getElementById(sheetId.replace("Sheet", "SheetOverlay"));
  if (!sheet || !overlay) return;

  sheet.classList.remove("bottom-sheet--active");
  overlay.classList.remove("bottom-sheet-overlay--active");
  document.body.style.overflow = "";

  if (overlay._closeHandler) {
    overlay.removeEventListener("click", overlay._closeHandler);
    overlay._closeHandler = null;
  }
  if (sheet._escHandler) {
    document.removeEventListener("keydown", sheet._escHandler);
    sheet._escHandler = null;
  }
}

// Close buttons inside sheets
document.querySelectorAll('[data-action="close-sheet"]').forEach((btn) => {
  btn.addEventListener("click", () => {
    const sheet = btn.closest(".bottom-sheet");
    if (sheet) closeBottomSheet(sheet.id);
  });
});

// ── Balance Breakdown Sheet ─────────────────────────────────────────────────
function populateBalanceSheet() {
  const body = document.getElementById("balanceSheetBody");
  if (!body || !_lastBalanceData) return;

  const { openingBalance, heroIncome, heroSpent, available, perAccountOpenings } = _lastBalanceData;
  const rows = [];

  // Opening balance row
  rows.push(`
    <div class="balance-breakdown__row">
      <div class="balance-breakdown__label">
        <div class="balance-breakdown__icon balance-breakdown__icon--opening">
          <svg width="16" height="16" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round"><polyline points="1 4 1 10 7 10"/><path d="M3.51 15a9 9 0 1 0 2.13-9.36L1 10"/></svg>
        </div>
        <div>
          <div class="balance-breakdown__name">Opening Balance</div>
          <div class="balance-breakdown__sub">${perAccountOpenings.map(p => `${escapeHtml(p.acc.name)}: ${formatMoney(p.opening)}`).join(" · ")}</div>
        </div>
      </div>
      <div class="balance-breakdown__value">${formatMoney(openingBalance)}</div>
    </div>
  `);

  // Income row
  rows.push(`
    <div class="balance-breakdown__row">
      <div class="balance-breakdown__label">
        <div class="balance-breakdown__icon balance-breakdown__icon--income">
          <svg width="16" height="16" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round"><line x1="12" y1="19" x2="12" y2="5"/><polyline points="5 12 12 5 19 12"/></svg>
        </div>
        <div>
          <div class="balance-breakdown__name">Income</div>
          <div class="balance-breakdown__sub">Effective carry-forward + this month</div>
        </div>
      </div>
      <div class="balance-breakdown__value" style="color: var(--color-success)">${formatMoney(heroIncome)}</div>
    </div>
  `);

  // Spent row
  rows.push(`
    <div class="balance-breakdown__row">
      <div class="balance-breakdown__label">
        <div class="balance-breakdown__icon balance-breakdown__icon--spent">
          <svg width="16" height="16" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round"><line x1="12" y1="5" x2="12" y2="19"/><polyline points="19 12 12 19 5 12"/></svg>
        </div>
        <div>
          <div class="balance-breakdown__name">Spent</div>
          <div class="balance-breakdown__sub">Total debits this month</div>
        </div>
      </div>
      <div class="balance-breakdown__value" style="color: var(--color-danger)">${formatMoney(heroSpent)}</div>
    </div>
  `);

  // Total row
  rows.push(`
    <div class="balance-breakdown__total">
      <span class="balance-breakdown__total-label">Available Balance</span>
      <span class="balance-breakdown__total-value">${formatMoney(available)}</span>
    </div>
  `);

  body.innerHTML = rows.join("");
}

// Open balance sheet handler
document.querySelectorAll('[data-action="open-balance-sheet"]').forEach((btn) => {
  btn.addEventListener("click", () => {
    populateBalanceSheet();
    openBottomSheet("balanceSheet");
  });
});

// ── Accounts Detail Sheet ───────────────────────────────────────────────────
function populateAccountsSheet() {
  const body = document.getElementById("accountsSheetBody");
  if (!body) return;

  const active = cachedAccounts.filter((a) => !a.archived);
  if (active.length === 0) {
    body.innerHTML = `<p style="text-align:center;color:var(--text-muted);padding:20px 0">No accounts yet. Add one from the Accounts tab.</p>`;
    return;
  }

  const accountIcons = { bank: "🏦", cash: "💵", wallet: "👛", card: "💳", upi: "📱", savings: "🐷" };
  const rows = active.map((acc) => {
    const bal = getAccountBalance(acc.id);
    const icon = accountIcons[acc.type?.toLowerCase?.()] || "🏦";
    return `
      <div class="accounts-detail__item">
        <div class="accounts-detail__icon">${icon}</div>
        <div class="accounts-detail__info">
          <div class="accounts-detail__name">${escapeHtml(acc.name)}</div>
          <div class="accounts-detail__type">${acc.type || "Account"}</div>
        </div>
        <div class="accounts-detail__balance" style="color: ${bal < 0 ? "var(--color-danger)" : "var(--text-primary)"}">${formatMoney(bal)}</div>
      </div>
    `;
  });

  const total = active.reduce((s, a) => s + getAccountBalance(a.id), 0);
  rows.push(`
    <div class="balance-breakdown__total" style="margin-top: 8px">
      <span class="balance-breakdown__total-label">Total</span>
      <span class="balance-breakdown__total-value">${formatMoney(total)}</span>
    </div>
  `);

  body.innerHTML = rows.join("");
}

// Open accounts sheet handler
document.querySelectorAll('[data-action="open-accounts-sheet"]').forEach((btn) => {
  btn.addEventListener("click", (e) => {
    e.stopPropagation();
    populateAccountsSheet();
    openBottomSheet("accountsSheet");
  });
});

// ══════════════════════════════════════════════════════════════════════════════
//  WIDGET CUSTOMIZATION SYSTEM
// ══════════════════════════════════════════════════════════════════════════════

function applyWidgetConfig(config) {
  document.querySelectorAll("[data-widget]").forEach((el) => {
    const key = el.getAttribute("data-widget");
    if (key === "balance") return; // balance always visible
    if (config[key] === false) {
      el.classList.add("dash-widget--hidden");
    } else {
      el.classList.remove("dash-widget--hidden");
    }
  });
}

function getActiveWidgetConfig() {
  if (_activeWidgetPreset === "custom") return _customWidgetConfig;
  return WIDGET_PRESETS[_activeWidgetPreset] || WIDGET_PRESETS.balanced;
}

async function loadWidgetPreferences() {
  try {
    const saved = await getSetting("widgetPreset");
    if (saved) {
      _activeWidgetPreset = saved.preset || "balanced";
      _customWidgetConfig = { ..._DEFAULT_ALL_ON, ...saved.custom };
    }
    applyWidgetConfig(getActiveWidgetConfig());
  } catch { /* use defaults */ }
}

async function saveWidgetPreferences() {
  try {
    await putSetting("widgetPreset", {
      preset: _activeWidgetPreset,
      custom: _customWidgetConfig,
    });
  } catch { /* ignore */ }
}

function updateWidgetSheetUI() {
  // Update preset buttons
  document.querySelectorAll("[data-preset]").forEach((btn) => {
    btn.classList.toggle("widget-preset-btn--active", btn.dataset.preset === _activeWidgetPreset);
  });

  // Show/hide toggle list (only for custom)
  const toggleList = document.getElementById("widgetToggleList");
  if (toggleList) {
    toggleList.style.display = _activeWidgetPreset === "custom" ? "" : "none";
  }

  // Update toggle switches
  const config = getActiveWidgetConfig();
  document.querySelectorAll("[data-widget-toggle]").forEach((input) => {
    const key = input.dataset.widgetToggle;
    input.checked = config[key] !== false;
    input.disabled = _activeWidgetPreset !== "custom";
  });
}

// Open widget sheet handler
document.querySelectorAll('[data-action="open-widget-sheet"]').forEach((btn) => {
  btn.addEventListener("click", () => {
    updateWidgetSheetUI();
    openBottomSheet("widgetSheet");
  });
});

// Preset selection
document.getElementById("widgetPresets")?.addEventListener("click", (e) => {
  const btn = e.target.closest("[data-preset]");
  if (!btn) return;
  _activeWidgetPreset = btn.dataset.preset;
  applyWidgetConfig(getActiveWidgetConfig());
  updateWidgetSheetUI();
  saveWidgetPreferences();
});

// Custom toggle switches
document.getElementById("widgetToggleList")?.addEventListener("change", (e) => {
  const input = e.target.closest("[data-widget-toggle]");
  if (!input) return;
  const key = input.dataset.widgetToggle;
  _customWidgetConfig[key] = input.checked;
  applyWidgetConfig(_customWidgetConfig);
  saveWidgetPreferences();
});

// ── Motivation Card ─────────────────────────────────────────────────────────
function getMotivation(visible, monthExpense, monthIncome, avgDaily) {
  const today = localDateKey();
  const month = currentMonthKey();
  const prevMo = prevMonthKey();
  const hour = new Date().getHours();
  const dayOfMonth = new Date().getDate();

  const allDays = new Set(visible.map((e) => e.dateKey));
  let streak = 0;
  const d = new Date();
  if (!allDays.has(localDateKey(d))) d.setDate(d.getDate() - 1);
  while (allDays.has(localDateKey(d))) { streak++; d.setDate(d.getDate() - 1); }

  if (visible.length < 5) {
    return { emoji: "🌱", text: "Welcome! Start tracking", sub: "7 days of data-kku aprom insights varum" };
  }

  const daysSinceLastEntry = (() => {
    const sorted = [...allDays].sort().reverse();
    if (!sorted.length) return 999;
    const last = sorted[0];
    const diff = (new Date(today).getTime() - new Date(last).getTime()) / 86400000;
    return Math.round(diff);
  })();
  if (daysSinceLastEntry >= 3) {
    return { emoji: "👋", text: "Welcome back!", sub: "Un accounts ready-a irukku" };
  }

  if (dayOfMonth === 1) {
    const lastMonthDebits = visible
      .filter((e) => isDebitForMonth(e, prevMo))
      .reduce((s, e) => s + (Number(e.amount) || 0), 0);
    const lastMonthCredits = visible
      .filter((e) => isCreditForMonth(e, prevMo))
      .reduce((s, e) => s + (Number(e.amount) || 0), 0);
    const saved = lastMonthCredits - lastMonthDebits;
    if (saved > 0) {
      return { emoji: "🎉", text: "Pudhu maasam!", sub: `Last month ${formatMoney(saved)} save panniteenga!` };
    }
    return { emoji: "✨", text: "Pudhu maasam, pudhu start!", sub: "Intha maasam nalla irukkum" };
  }

  const recentCredit = visible.find(
    (e) => normalizeType(e.type) === "credit" && e.dateKey === today && Number(e.amount) > 5000
  );
  if (recentCredit) {
    return { emoji: "💰", text: "Income vandhuruchu!", sub: `${formatMoney(recentCredit.amount)} credited` };
  }

  if (streak >= 3) {
    return { emoji: "🔥", text: `${streak}-day streak!`, sub: "Consistent-a track pannureenga — super!" };
  }

  const todayDebits = visible.filter((e) => normalizeType(e.type) === "debit" && e.dateKey === today);
  if (todayDebits.length === 0 && hour >= 18) {
    return { emoji: "🧘", text: "Innikku zero spend!", sub: avgDaily > 0 ? `${formatMoney(avgDaily)} save aagiruchu!` : "Nalla discipline!" };
  }

  if (dayOfMonth >= 15 && monthIncome > 0) {
    const rate = Math.round(((monthIncome - monthExpense) / monthIncome) * 100);
    if (rate >= 40) {
      return { emoji: "🎯", text: `${rate}% savings rate!`, sub: "Semma discipline — keep it up!" };
    }
    if (rate >= 20) {
      return { emoji: "💪", text: `${rate}% saved this month`, sub: "Nalla pogudhu!" };
    }
  }

  const prevMonthDebits = visible
    .filter((e) => isDebitForMonth(e, prevMo))
    .reduce((s, e) => s + (Number(e.amount) || 0), 0);
  if (dayOfMonth >= 20 && prevMonthDebits > 0) {
    const projected = (monthExpense / dayOfMonth) * 30;
    if (projected < prevMonthDebits * 0.9) {
      const pctLess = Math.round((1 - projected / prevMonthDebits) * 100);
      return { emoji: "📉", text: `${pctLess}% less than last month!`, sub: "Nalla control panniteenga!" };
    }
  }

  const txCount = visible.filter((e) => String(e.dateKey).startsWith(month)).length;
  if (txCount > 0) {
    return { emoji: "📝", text: `${txCount} entries this month`, sub: "Track panra every entry un-ku help pannudhu" };
  }

  return { emoji: "💡", text: "Innikku track pannunga", sub: "Oru entry-la start pannunga!" };
}

function getAllInsights(visible, monthExpense, monthIncome, avgDaily) {
  const insights = [];
  const month = currentMonthKey();
  const prevMo = prevMonthKey();
  const dayOfMonth = new Date().getDate();

  // 1. Primary motivation insight — always first
  insights.push(getMotivation(visible, monthExpense, monthIncome, avgDaily));

  // 2. Month-over-month spending comparison
  const prevMonthDebits = visible
    .filter((e) => isDebitForMonth(e, prevMo))
    .reduce((s, e) => s + (Number(e.amount) || 0), 0);
  if (prevMonthDebits > 0 && monthExpense > 0) {
    const pctChange = Math.round(((monthExpense - prevMonthDebits) / prevMonthDebits) * 100);
    if (pctChange < 0) {
      insights.push({ emoji: "📉", text: `${Math.abs(pctChange)}% less than last month!`, sub: `Last month ${formatMoney(prevMonthDebits)} → this month ${formatMoney(monthExpense)}` });
    } else if (pctChange > 10) {
      insights.push({ emoji: "📈", text: `${pctChange}% more than last month`, sub: `Last month ${formatMoney(prevMonthDebits)} → this month ${formatMoney(monthExpense)}` });
    }
  }

  // 3. Top spending category this month
  const monthDebits = visible.filter((e) => isDebitForMonth(e, month));
  if (monthDebits.length > 0) {
    const catTotals = {};
    monthDebits.forEach((e) => {
      const cat = e.category || "Uncategorized";
      catTotals[cat] = (catTotals[cat] || 0) + Number(e.amount);
    });
    const topCat = Object.entries(catTotals).sort((a, b) => b[1] - a[1])[0];
    if (topCat) {
      insights.push({ emoji: "🏷️", text: `Most spent: ${escapeHtml(topCat[0])}`, sub: `${formatMoney(topCat[1])} this month` });
    }
  }

  // 4. Budget remaining (if budgets exist)
  if (cachedBudgets.length > 0) {
    const totalBudget = cachedBudgets.reduce((s, b) => s + (Number(b.amount) || 0), 0);
    const remaining = totalBudget - monthExpense;
    if (remaining > 0) {
      insights.push({ emoji: "💳", text: `Budget-la ${formatMoney(remaining)} irukku`, sub: `${formatMoney(totalBudget)}-la ${formatMoney(monthExpense)} used` });
    } else if (remaining < 0) {
      insights.push({ emoji: "⚠️", text: `Budget ${formatMoney(Math.abs(remaining))} over!`, sub: `Budget ${formatMoney(totalBudget)} — Spent ${formatMoney(monthExpense)}` });
    }
  }

  // 5. No-spend streak
  const allDays = new Set(
    visible.filter((e) => normalizeType(e.type) === "debit").map((e) => e.dateKey)
  );
  let noSpendStreak = 0;
  const d = new Date();
  // Count consecutive days with no debit starting from today going backwards
  while (!allDays.has(localDateKey(d))) {
    noSpendStreak++;
    d.setDate(d.getDate() - 1);
    if (noSpendStreak > 365) break;
  }
  if (noSpendStreak > 0 && noSpendStreak <= 365) {
    insights.push({ emoji: "🧘", text: `${noSpendStreak} days zero spend!`, sub: "Nalla discipline — savings grow aagiruchu!" });
  }

  // 6. Savings rate
  if (monthIncome > 0 && dayOfMonth >= 5) {
    const savingsRate = Math.round(((monthIncome - monthExpense) / monthIncome) * 100);
    if (savingsRate > 0) {
      insights.push({ emoji: "💰", text: `${savingsRate}% income save panniteenga!`, sub: `${formatMoney(monthIncome - monthExpense)} saved so far` });
    }
  }

  // 7. Feature discovery tips — contextual, low-priority
  const discoveryTips = getFeatureDiscoveryTips();
  if (discoveryTips.length && insights.length < 5) {
    // Pick one tip per session (day-seeded random)
    const dayOfYear = Math.floor((Date.now() - new Date(new Date().getFullYear(), 0, 0).getTime()) / 86400000);
    const tip = discoveryTips[dayOfYear % discoveryTips.length];
    insights.push(tip);
  }

  // Return 2-5 insights max, filter duplicates by text
  const seen = new Set();
  const unique = insights.filter((i) => {
    if (seen.has(i.text)) return false;
    seen.add(i.text);
    return true;
  });
  return unique.slice(0, 5);
}

/**
 * Returns contextual feature tips based on what the user has/hasn't used.
 * Each tip highlights a feature they might not know about.
 */
function getFeatureDiscoveryTips() {
  const tips = [];
  const expenses = cachedExpenses.filter((e) => !e.deleted);
  const totalEntries = expenses.length;

  // Tip: Multi-line chat entry
  if (totalEntries >= 5) {
    tips.push({
      emoji: "💡",
      text: "Oru time-la multiple expenses add pannunga",
      sub: "Chat-la each expense oru new line-la type pannunga — ellaam oru click-la save aagum!",
    });
  }

  // Tip: Budget setup
  if ((!cachedBudgets || cachedBudgets.length === 0) && totalEntries >= 10) {
    tips.push({
      emoji: "🎯",
      text: "Monthly budget set pannunga",
      sub: "Category-wise limit set pannunga — over spend aagum-bodhu alert varum",
    });
  }

  // Tip: Private entries
  const hasPrivate = expenses.some((e) => e.isPrivate);
  if (!hasPrivate && totalEntries >= 5) {
    tips.push({
      emoji: "🔒",
      text: "Private entries add pannunga",
      sub: "Chat-la 'private' nu type pannunga — unlock pannaa-dhaan theriyum!",
    });
  }

  // Tip: Recurring expenses
  if ((!cachedRecurring || cachedRecurring.length === 0) && totalEntries >= 15) {
    tips.push({
      emoji: "🔄",
      text: "Recurring expenses set pannunga",
      sub: "Rent, EMI, subscriptions auto-a track aagum — marakkaadhu!",
    });
  }

  // Tip: Multiple accounts
  if (cachedAccounts && cachedAccounts.length <= 1 && totalEntries >= 10) {
    tips.push({
      emoji: "🏦",
      text: "Multiple accounts add pannunga",
      sub: "Bank, cash, UPI — separate-a balance paakalaam",
    });
  }

  // Tip: Next month income
  const hasNextMonth = expenses.some((e) => e.forNextMonth);
  if (!hasNextMonth && totalEntries >= 20) {
    tips.push({
      emoji: "📅",
      text: "Next month income tag pannunga",
      sub: "Month end-la salary vandha, next month-ku tag pannunga!",
    });
  }

  // Tip: Dark mode
  tips.push({
    emoji: "🌙",
    text: "Dark mode try pannunga",
    sub: "Top bar-la ☀️/🌙 icon tap pannunga — night-la easy-a paakkalaam!",
  });

  // Tip: Offline capability
  tips.push({
    emoji: "✈️",
    text: "Internet illama-yum velai seyyum",
    sub: "Offline-la add pannunga — internet vandha-dhum sync aagum!",
  });

  return tips;
}

function renderMotivation() {
  if (!el.insightCarousel) return;
  const visible = getVisibleExpenses();
  const month = currentMonthKey();
  const monthExpense = visible
    .filter((e) => isDebitForMonth(e, month))
    .reduce((s, e) => s + (Number(e.amount) || 0), 0);
  const monthIncome = visible
    .filter((e) => isCreditForMonth(e, month))
    .reduce((s, e) => s + (Number(e.amount) || 0), 0);
  const dayOfMonth = new Date().getDate();
  const avgDaily = dayOfMonth > 0 ? monthExpense / dayOfMonth : 0;

  const insights = getAllInsights(visible, monthExpense, monthIncome, avgDaily);

  // Clear previous interval
  if (insightInterval) {
    clearInterval(insightInterval);
    insightInterval = null;
  }

  // Populate slides
  el.insightTrack.innerHTML = insights.map((ins, i) =>
    `<div class="insight-slide${i === 0 ? " insight-slide--active" : ""}">` +
      `<span class="insight-slide__emoji">${ins.emoji}</span>` +
      `<div class="insight-slide__body">` +
        `<p class="insight-slide__text">${escapeHtml(ins.text)}</p>` +
        `<p class="insight-slide__sub">${escapeHtml(ins.sub)}</p>` +
      `</div>` +
    `</div>`
  ).join("");

  // Populate dots (only if more than 1 insight)
  if (insights.length > 1) {
    el.insightDots.innerHTML = insights.map((_, i) =>
      `<button class="insight-dot${i === 0 ? " insight-dot--active" : ""}" data-index="${i}" aria-label="Insight ${i + 1}"></button>`
    ).join("");
    el.insightDots.style.display = "";
  } else {
    el.insightDots.innerHTML = "";
    el.insightDots.style.display = "none";
    return; // No auto-rotate needed for single insight
  }

  let currentSlide = 0;
  let sweepRaf = null;    // requestAnimationFrame id for border sweep

  function startBorderSweep() {
    // Cancel any running sweep
    if (sweepRaf) { cancelAnimationFrame(sweepRaf); sweepRaf = null; }
    const active = el.insightTrack.querySelector(".insight-slide--active");
    if (!active) return;
    active.style.setProperty("--sweep", "0deg");
    let start = null;
    const duration = 5000; // matches auto-rotate interval
    (function tick(ts) {
      if (!start) start = ts;
      const p = Math.min((ts - start) / duration, 1);
      active.style.setProperty("--sweep", `${(p * 360).toFixed(1)}deg`);
      if (p < 1 && active.classList.contains("insight-slide--active")) {
        sweepRaf = requestAnimationFrame(tick);
      }
    })(performance.now());
  }

  function goToSlide(index) {
    const slides = el.insightTrack.querySelectorAll(".insight-slide");
    const dots = el.insightDots.querySelectorAll(".insight-dot");
    slides.forEach((s, i) => {
      s.classList.toggle("insight-slide--active", i === index);
      if (i !== index) s.style.removeProperty("--sweep");
    });
    dots.forEach((d, i) => d.classList.toggle("insight-dot--active", i === index));
    currentSlide = index;
    startBorderSweep();
  }

  // Kick off the first sweep
  startBorderSweep();

  // Dot click handler — remove previous listener to prevent accumulation
  if (el.insightDots._clickHandler) {
    el.insightDots.removeEventListener("click", el.insightDots._clickHandler);
  }
  el.insightDots._clickHandler = (e) => {
    const dot = e.target.closest(".insight-dot");
    if (!dot) return;
    const index = Number(dot.dataset.index);
    goToSlide(index);
    // Reset auto-rotate using the same guarded interval
    if (insightInterval) clearInterval(insightInterval);
    insightInterval = setInterval(() => {
      if (document.hidden) return;
      goToSlide((currentSlide + 1) % insights.length);
    }, 5000);
  };
  el.insightDots.addEventListener("click", el.insightDots._clickHandler);

  // Start auto-rotate (pause when tab is hidden to save CPU)
  insightInterval = setInterval(() => {
    if (document.hidden) return; // Skip rotation when tab is not visible
    goToSlide((currentSlide + 1) % insights.length);
  }, 5000);
}

// ── Weekly Recap Card ────────────────────────────────────────────────────────
let _weeklyRecapConfettiFired = false;
let _weeklyRecapOffset = 0; // 0 = current week, -1 = previous week

function renderWeeklyRecap(offset) {
  const card = document.getElementById("weeklyRecapCard");
  if (!card) return;

  // Use passed offset or stored state
  if (typeof offset === "number") _weeklyRecapOffset = offset;
  const weekOffset = _weeklyRecapOffset;

  const expenses = cachedExpenses.filter((e) => !e.deleted);
  const summary = getWeeklySummary(expenses, weekOffset);
  const prevSummary = getWeeklySummary(expenses, weekOffset - 1);
  const hasPrevWeek = prevSummary.show;

  // Build header with nav + collapsed body
  const hasData = summary.show;
  const {
    weekSpent = 0, weekIncome = 0, entryCount = 0, daysTracked = 0,
    topCategory, topCategoryAmount = 0, avgDaily = 0, perfectWeek = false,
    comparedToLastWeek, weekLabel = "", encouragement = "", emoji = "📊",
    isCurrentWeek = true,
  } = summary;

  // Build comparison badge
  let compBadge = "";
  if (hasData && comparedToLastWeek !== null) {
    const isDown = comparedToLastWeek < 0;
    const isUp = comparedToLastWeek > 0;
    const arrow = isDown ? "↓" : isUp ? "↑" : "→";
    const cls = isDown ? "weekly-recap__badge--down" : isUp ? "weekly-recap__badge--up" : "weekly-recap__badge--same";
    compBadge = `<span class="weekly-recap__badge ${cls}">${arrow} ${Math.abs(comparedToLastWeek)}% vs last week</span>`;
  }

  // Top category icon
  const catEmojis = {
    Food: "🍽️", Transport: "🚗", Shopping: "🛍️", Bills: "📱", Health: "💊",
    Entertainment: "🎬", Education: "📚", Groceries: "🛒", Fuel: "⛽",
    Recharge: "📲", EMI: "🏦", Rent: "🏠", Other: "📋",
  };
  const topCatEmoji = catEmojis[topCategory] || "📋";

  // Days tracked progress dots — compute for the target week (Sun–Sat)
  const dayLabels = ["S", "M", "T", "W", "T", "F", "S"];
  const now = new Date();
  const today = new Date(now); today.setHours(0, 0, 0, 0);
  const dayOfWeek = today.getDay(); // 0=Sun, 6=Sat
  const currentSunday = new Date(today);
  currentSunday.setDate(today.getDate() - dayOfWeek);
  const targetSunday = new Date(currentSunday);
  targetSunday.setDate(targetSunday.getDate() + weekOffset * 7);

  const activeDays = new Set(expenses.map((e) => e.dateKey));
  const dayDots = dayLabels.map((label, i) => {
    const d = new Date(targetSunday);
    d.setDate(d.getDate() + i);
    const key = `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, "0")}-${String(d.getDate()).padStart(2, "0")}`;
    const tracked = activeDays.has(key);
    const isFuture = d > now;
    const cls = tracked ? " weekly-recap__day--active" : isFuture ? " weekly-recap__day--future" : "";
    return `<span class="weekly-recap__day${cls}" title="${tracked ? "Tracked" : isFuture ? "Upcoming" : "No entries"}">${label}</span>`;
  }).join("");

  // Week label text
  const periodLabel = isCurrentWeek ? "This Week" : "Previous Week";
  const navLabel = escapeHtml(weekLabel);

  // Build body content
  let bodyContent = "";
  if (hasData) {
    bodyContent =
      `<div class="weekly-recap__days">${dayDots}</div>` +
      `<div class="weekly-recap__stats">` +
        `<div class="weekly-recap__stat">` +
          `<span class="weekly-recap__stat-label">Spent</span>` +
          `<strong class="weekly-recap__stat-value weekly-recap__stat-value--spent">${formatMoney(weekSpent)}</strong>` +
          compBadge +
        `</div>` +
        `<div class="weekly-recap__stat">` +
          `<span class="weekly-recap__stat-label">Income</span>` +
          `<strong class="weekly-recap__stat-value weekly-recap__stat-value--income">${formatMoney(weekIncome)}</strong>` +
        `</div>` +
        `<div class="weekly-recap__stat">` +
          `<span class="weekly-recap__stat-label">Daily Avg</span>` +
          `<strong class="weekly-recap__stat-value">${formatMoney(avgDaily)}</strong>` +
        `</div>` +
        `<div class="weekly-recap__stat">` +
          `<span class="weekly-recap__stat-label">Entries</span>` +
          `<strong class="weekly-recap__stat-value">${entryCount}</strong>` +
        `</div>` +
      `</div>` +
      (topCategory
        ? `<div class="weekly-recap__top-cat">` +
            `<span>${topCatEmoji}</span>` +
            `<span>Top: <strong>${escapeHtml(topCategory)}</strong> — ${formatMoney(topCategoryAmount)}</span>` +
          `</div>`
        : "") +
      `<p class="weekly-recap__encouragement">${escapeHtml(encouragement)}</p>`;
  } else {
    bodyContent =
      `<div class="weekly-recap__days">${dayDots}</div>` +
      `<div class="weekly-recap__empty">` +
        `<span class="weekly-recap__empty-icon">📝</span>` +
        `<p>No expenses tracked ${isCurrentWeek ? "yet this week" : "for this week"}. ${isCurrentWeek ? "Start adding to see your recap!" : ""}</p>` +
      `</div>`;
  }

  card.innerHTML =
    `<div class="weekly-recap__header">` +
      `<span class="weekly-recap__emoji">${emoji}</span>` +
      `<div class="weekly-recap__title-group">` +
        `<strong class="weekly-recap__title">Week in Review</strong>` +
        `<span class="weekly-recap__period">${periodLabel} · ${navLabel}</span>` +
      `</div>` +
      (perfectWeek ? `<span class="weekly-recap__perfect" title="Perfect week!">🌟</span>` : "") +
      `<button class="weekly-recap__toggle" aria-label="Expand or collapse" title="Expand / Collapse">` +
        `<svg class="weekly-recap__chevron" width="16" height="16" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.5" stroke-linecap="round"><polyline points="6 9 12 15 18 9"/></svg>` +
      `</button>` +
    `</div>` +
    `<div class="weekly-recap__body">` +
      bodyContent +
      `<div class="weekly-recap__nav">` +
        `<button class="weekly-recap__nav-btn" data-dir="prev" ${!hasPrevWeek ? "disabled" : ""} aria-label="Previous week" title="Previous week">` +
          `<svg width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.5" stroke-linecap="round"><polyline points="15 18 9 12 15 6"/></svg>` +
          `<span>Prev</span>` +
        `</button>` +
        `<button class="weekly-recap__nav-btn" data-dir="current" ${isCurrentWeek ? "disabled" : ""} aria-label="Current week" title="Current week">` +
          `<span>This Week</span>` +
          `<svg width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.5" stroke-linecap="round"><polyline points="9 18 15 12 9 6"/></svg>` +
        `</button>` +
      `</div>` +
    `</div>`;

  card.classList.remove("hidden");

  // Default collapsed — only expand if user has manually expanded it
  if (!card.dataset.expanded) {
    card.classList.add("weekly-recap--collapsed");
  }

  // Fire confetti once per session for perfect weeks
  if (hasData && perfectWeek && !_weeklyRecapConfettiFired && isCurrentWeek) {
    _weeklyRecapConfettiFired = true;
    // Only fire if card is expanded
    if (card.dataset.expanded) {
      setTimeout(() => {
        miniConfetti(card, 25);
        haptic("success");
      }, 600);
    }
  }

  // Toggle collapse/expand
  const toggleBtn = card.querySelector(".weekly-recap__toggle");
  if (toggleBtn) {
    toggleBtn.addEventListener("click", () => {
      const isCollapsed = card.classList.contains("weekly-recap--collapsed");
      card.classList.toggle("weekly-recap--collapsed");
      if (isCollapsed) {
        card.dataset.expanded = "1";
        // Fire confetti if it was pending
        if (hasData && perfectWeek && !_weeklyRecapConfettiFired && isCurrentWeek) {
          _weeklyRecapConfettiFired = true;
          setTimeout(() => {
            miniConfetti(card, 25);
            haptic("success");
          }, 400);
        }
      } else {
        delete card.dataset.expanded;
      }
    });
  }

  // Week navigation
  card.querySelectorAll(".weekly-recap__nav-btn").forEach((btn) => {
    btn.addEventListener("click", (e) => {
      e.stopPropagation();
      const dir = btn.dataset.dir;
      if (dir === "prev") {
        renderWeeklyRecap(_weeklyRecapOffset - 1);
      } else if (dir === "current") {
        renderWeeklyRecap(0);
      }
    }, { once: true });
  });
}

// ── Monthly Recap Card ───────────────────────────────────────────────────────
let _monthlyRecapDismissed = false;
let _monthlyRecapConfettiFired = false;

function renderMonthlyRecap() {
  const card = document.getElementById("monthlyRecapCard");
  if (!card) return;

  if (_monthlyRecapDismissed) {
    card.classList.add("hidden");
    return;
  }

  const expenses = cachedExpenses.filter((e) => !e.deleted);
  const summary = getMonthlySummary(expenses);

  if (!summary.show) {
    card.classList.add("hidden");
    card.innerHTML = "";
    return;
  }

  const {
    monthSpent, monthIncome, savings, savingsRate, entryCount,
    daysTracked, totalDays, topCategory, topCategoryAmount, avgDaily,
    monthName, year, encouragement, emoji, comparedToPrevMonth,
  } = summary;

  // Comparison badge
  let compBadge = "";
  if (comparedToPrevMonth !== null) {
    const isDown = comparedToPrevMonth < 0;
    const isUp = comparedToPrevMonth > 0;
    const arrow = isDown ? "↓" : isUp ? "↑" : "→";
    const cls = isDown ? "monthly-recap__badge--down" : isUp ? "monthly-recap__badge--up" : "monthly-recap__badge--same";
    compBadge = `<span class="monthly-recap__badge ${cls}">${arrow} ${Math.abs(comparedToPrevMonth)}% vs prev month</span>`;
  }

  // Top category icon
  const catEmojis = {
    Food: "🍽️", Transport: "🚗", Shopping: "🛍️", Bills: "📱", Health: "💊",
    Entertainment: "🎬", Education: "📚", Groceries: "🛒", Fuel: "⛽",
    Recharge: "📲", EMI: "🏦", Rent: "🏠", Other: "📋",
  };
  const topCatEmoji = catEmojis[topCategory] || "📋";

  // Tracking coverage bar
  const coveragePct = Math.round((daysTracked / totalDays) * 100);

  card.innerHTML =
    `<div class="monthly-recap__header">` +
      `<span class="monthly-recap__emoji">${emoji}</span>` +
      `<div class="monthly-recap__title-group">` +
        `<strong class="monthly-recap__title">${escapeHtml(monthName)} ${year} Recap</strong>` +
        `<span class="monthly-recap__sub">${daysTracked}/${totalDays} days tracked • ${entryCount} entries</span>` +
      `</div>` +
      `<button class="monthly-recap__dismiss" aria-label="Dismiss">` +
        `<svg width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.5" stroke-linecap="round"><line x1="18" y1="6" x2="6" y2="18"/><line x1="6" y1="6" x2="18" y2="18"/></svg>` +
      `</button>` +
    `</div>` +

    `<div class="monthly-recap__coverage">` +
      `<div class="monthly-recap__coverage-bar">` +
        `<div class="monthly-recap__coverage-fill" style="width: ${coveragePct}%"></div>` +
      `</div>` +
      `<span class="monthly-recap__coverage-label">${coveragePct}% tracking coverage</span>` +
    `</div>` +

    `<div class="monthly-recap__stats">` +
      `<div class="monthly-recap__stat">` +
        `<span class="monthly-recap__stat-label">Spent</span>` +
        `<strong class="monthly-recap__stat-value monthly-recap__stat-value--spent">${formatMoney(monthSpent)}</strong>` +
        compBadge +
      `</div>` +
      `<div class="monthly-recap__stat">` +
        `<span class="monthly-recap__stat-label">Income</span>` +
        `<strong class="monthly-recap__stat-value monthly-recap__stat-value--income">${formatMoney(monthIncome)}</strong>` +
      `</div>` +
      `<div class="monthly-recap__stat">` +
        `<span class="monthly-recap__stat-label">Saved</span>` +
        `<strong class="monthly-recap__stat-value ${savings >= 0 ? "monthly-recap__stat-value--income" : "monthly-recap__stat-value--spent"}">${formatMoney(Math.abs(savings))}</strong>` +
      `</div>` +
      `<div class="monthly-recap__stat">` +
        `<span class="monthly-recap__stat-label">Daily Avg</span>` +
        `<strong class="monthly-recap__stat-value">${formatMoney(avgDaily)}</strong>` +
      `</div>` +
    `</div>` +

    (topCategory
      ? `<div class="monthly-recap__top-cat">` +
          `<span>${topCatEmoji}</span>` +
          `<span>Top: <strong>${escapeHtml(topCategory)}</strong> — ${formatMoney(topCategoryAmount)}</span>` +
        `</div>`
      : "") +

    `<p class="monthly-recap__encouragement">${escapeHtml(encouragement)}</p>`;

  card.classList.remove("hidden");

  // Confetti for great savings months
  if (savingsRate >= 20 && !_monthlyRecapConfettiFired) {
    _monthlyRecapConfettiFired = true;
    setTimeout(() => {
      miniConfetti(card, 30);
      emojiRain("🎉", 8);
      haptic("success");
    }, 800);
  }

  // Dismiss handler
  const dismissBtn = card.querySelector(".monthly-recap__dismiss");
  if (dismissBtn) {
    dismissBtn.addEventListener("click", () => {
      _monthlyRecapDismissed = true;
      card.style.maxHeight = card.scrollHeight + "px";
      card.style.overflow = "hidden";
      card.style.transition = "max-height 0.35s ease, opacity 0.3s ease, margin 0.35s ease";
      requestAnimationFrame(() => {
        card.style.maxHeight = "0";
        card.style.opacity = "0";
        card.style.marginBottom = "0";
        card.style.padding = "0 16px";
      });
      card.addEventListener("transitionend", () => card.classList.add("hidden"), { once: true });
    }, { once: true });
  }
}

// ── Year Wrap-up (Spotify Wrapped style) ────────────────────────────────────

let _wrapupCurrentSlide = 0;
let _wrapupData = null;

function shouldShowYearWrapup() {
  const now = new Date();
  const month = now.getMonth(); // 0-indexed: 11 = December, 0 = January
  const day = now.getDate();
  // Show in December (any day) or January 1-15
  return month === 11 || (month === 0 && day <= 15);
}

function getWrapupYear() {
  const now = new Date();
  // In January, wrap up previous year; in December, wrap up current year
  return now.getMonth() === 0 ? now.getFullYear() - 1 : now.getFullYear();
}

function renderYearWrapupBanner() {
  const banner = document.getElementById("yearWrapupBanner");
  if (!banner) return;

  if (!shouldShowYearWrapup()) {
    banner.classList.add("hidden");
    return;
  }

  const year = getWrapupYear();
  const yearSpan = document.getElementById("wrapupBannerYear");
  if (yearSpan) yearSpan.textContent = year;

  // Check if there's enough data
  const yearPrefix = `${year}-`;
  const yearExpenses = cachedExpenses.filter(
    (e) => !e.deleted && String(e.dateKey).startsWith(yearPrefix)
  );

  if (yearExpenses.length < 5) {
    banner.classList.add("hidden");
    return;
  }

  banner.classList.remove("hidden");

  // Click handler
  banner.onclick = () => openYearWrapup(year);

  // Also show the CTA in insights panel
  const insightsCta = document.getElementById("insightsWrapupCta");
  const insightsBtn = document.getElementById("insightsWrapupBtn");
  const insightsYear = document.getElementById("insightsWrapupYear");
  if (insightsCta) {
    insightsCta.classList.remove("hidden");
    if (insightsYear) insightsYear.textContent = year;
    if (insightsBtn) insightsBtn.onclick = () => openYearWrapup(year);
  }
}

function openYearWrapup(year) {
  const overlay = document.getElementById("yearWrapupOverlay");
  if (!overlay) return;

  _wrapupData = generateYearWrapup(cachedExpenses, cachedAccounts, year);
  if (!_wrapupData.hasData) {
    showToast("Not enough data for year wrap-up yet!", "info");
    return;
  }

  _wrapupCurrentSlide = 0;
  renderWrapupSlides();
  overlay.hidden = false;
  document.body.style.overflow = "hidden";

  // Fire confetti on open
  setTimeout(() => {
    miniConfetti(overlay, 40);
  }, 600);

  haptic("medium");
}

function closeYearWrapup() {
  const overlay = document.getElementById("yearWrapupOverlay");
  if (!overlay) return;
  overlay.hidden = true;
  document.body.style.overflow = "";
  _wrapupData = null;
}

function renderWrapupSlides() {
  const container = document.getElementById("wrapupSlides");
  const dotsContainer = document.getElementById("wrapupDots");
  if (!container || !_wrapupData) return;

  const data = _wrapupData;
  const fmt = formatMoney;
  const esc = escapeHtml;

  // Build slides HTML
  const slidesHtml = WRAPUP_SLIDES.map((slideKey) => {
    let content = "";

    switch (slideKey) {
      case "intro":
        content = buildIntroSlide(data);
        break;
      case "overview":
        content = buildOverviewSlide(data, fmt);
        break;
      case "monthly":
        content = buildMonthlySlide(data, fmt);
        break;
      case "categories":
        content = buildCategoriesSlide(data, fmt, esc);
        break;
      case "records":
        content = buildRecordsSlide(data, fmt, esc);
        break;
      case "patterns":
        content = buildPatternsSlide(data, fmt);
        break;
      case "discipline":
        content = buildDisciplineSlide(data);
        break;
      case "personality":
        content = buildPersonalitySlide(data, esc);
        break;
      case "funfacts":
        content = buildFunFactsSlide(data, esc);
        break;
      case "closing":
        content = buildClosingSlide(data, esc);
        break;
      default:
        content = "";
    }

    return `<div class="year-wrapup__slide${slideKey === "intro" ? " year-wrapup__slide--active" : ""}" data-slide="${slideKey}">${content}</div>`;
  }).join("");

  container.innerHTML = slidesHtml;

  // Build dots
  dotsContainer.innerHTML = WRAPUP_SLIDES.map(
    (_, i) => `<div class="year-wrapup__dot${i === 0 ? " year-wrapup__dot--active" : ""}"></div>`
  ).join("");

  updateWrapupNav();
}

function buildIntroSlide(data) {
  // Generate sparkle positions
  const sparkles = Array.from({ length: 15 }, (_, i) => {
    const left = 10 + Math.random() * 80;
    const top = 10 + Math.random() * 80;
    const delay = Math.random() * 2;
    const size = 2 + Math.random() * 4;
    return `<div class="wrapup-intro__sparkle" style="left:${left}%;top:${top}%;width:${size}px;height:${size}px;animation-delay:${delay}s"></div>`;
  }).join("");

  return `
    <div class="wrapup-intro__sparkles">${sparkles}</div>
    <div class="wrapup-intro__label">Your Year in Review</div>
    <div class="wrapup-intro__year">${data.year}</div>
    <div class="wrapup-intro__tagline">
      Let's see how you managed your money this year ✨
    </div>
  `;
}

function buildOverviewSlide(data, fmt) {
  const savingsClass = data.totalSavings >= 0 ? "savings-pos" : "savings-neg";
  return `
    <div class="wrapup-year-badge">${data.year} Overview</div>
    <div class="wrapup-slide-emoji">💰</div>
    <div class="wrapup-slide-title">Your Money Story</div>
    <div class="wrapup-slide-subtitle">${data.totalTransactions} transactions across ${data.activeMonths} months</div>
    <div class="wrapup-overview__grid">
      <div class="wrapup-overview__card">
        <div class="wrapup-overview__card-emoji">📈</div>
        <div class="wrapup-overview__card-value wrapup-overview__card-value--income">${fmt(data.totalIncome)}</div>
        <div class="wrapup-overview__card-label">Total Income</div>
      </div>
      <div class="wrapup-overview__card">
        <div class="wrapup-overview__card-emoji">📉</div>
        <div class="wrapup-overview__card-value wrapup-overview__card-value--expense">${fmt(data.totalSpent)}</div>
        <div class="wrapup-overview__card-label">Total Spent</div>
      </div>
      <div class="wrapup-overview__card wrapup-overview__card--full">
        <div class="wrapup-overview__card-emoji">${data.totalSavings >= 0 ? "🎉" : "💪"}</div>
        <div class="wrapup-overview__card-value wrapup-overview__card-value--${savingsClass}">${fmt(Math.abs(data.totalSavings))}</div>
        <div class="wrapup-overview__card-label">${data.totalSavings >= 0 ? `Saved! (${data.savingsRate}% savings rate)` : `Over budget — but you tracked it all!`}</div>
      </div>
    </div>
  `;
}

function buildMonthlySlide(data, fmt) {
  const maxSpent = Math.max(...data.monthlyData.map((m) => m.spent));

  const bars = data.monthlyData.map((m) => {
    const height = maxSpent > 0 ? Math.max(4, Math.round((m.spent / maxSpent) * 100)) : 4;
    let barClass = "wrapup-monthly__bar";
    if (m.monthName === data.maxSpentMonth.monthName && m.spent > 0) barClass += " wrapup-monthly__bar--max";
    else if (m.monthName === data.minSpentMonth.monthName && m.spent > 0) barClass += " wrapup-monthly__bar--min";

    return `<div class="wrapup-monthly__bar-group">
      <div class="${barClass}" style="height:${height}%"></div>
      <span class="wrapup-monthly__bar-label">${m.monthShort.charAt(0)}</span>
    </div>`;
  }).join("");

  return `
    <div class="wrapup-year-badge">${data.year} Journey</div>
    <div class="wrapup-slide-emoji">📊</div>
    <div class="wrapup-slide-title">Month by Month</div>
    <div class="wrapup-monthly__bars">${bars}</div>
    <div class="wrapup-monthly__highlights">
      <div class="wrapup-monthly__chip wrapup-monthly__chip--max">
        🔴 Most: <strong>${data.maxSpentMonth.monthName}</strong> · ${fmt(data.maxSpentMonth.spent)}
      </div>
      <div class="wrapup-monthly__chip wrapup-monthly__chip--min">
        🟢 Least: <strong>${data.minSpentMonth.monthName}</strong> · ${fmt(data.minSpentMonth.spent)}
      </div>
      ${data.bestSavingsMonth.savings > 0 ? `
      <div class="wrapup-monthly__chip wrapup-monthly__chip--best">
        💜 Best Savings: <strong>${data.bestSavingsMonth.monthName}</strong> · ${fmt(data.bestSavingsMonth.savings)}
      </div>` : ""}
    </div>
  `;
}

function buildCategoriesSlide(data, fmt, esc) {
  const items = data.topCategories.map((cat, i) => {
    const rank = i + 1;
    return `<div class="wrapup-categories__item">
      <div class="wrapup-categories__rank wrapup-categories__rank--${rank}">${rank}</div>
      <div class="wrapup-categories__emoji">${cat.emoji}</div>
      <div class="wrapup-categories__info">
        <div class="wrapup-categories__name">${esc(cat.name)}</div>
        <div class="wrapup-categories__bar-track">
          <div class="wrapup-categories__bar-fill" style="width:${cat.percentage}%"></div>
        </div>
      </div>
      <div class="wrapup-categories__pct">${cat.percentage}%</div>
    </div>`;
  }).join("");

  return `
    <div class="wrapup-year-badge">${data.year} Spending</div>
    <div class="wrapup-slide-emoji">🏆</div>
    <div class="wrapup-slide-title">Where Your Money Went</div>
    <div class="wrapup-slide-subtitle">${data.totalCategories} categories total</div>
    <div class="wrapup-categories__list">${items}</div>
  `;
}

function buildRecordsSlide(data, fmt, esc) {
  const biggestDate = data.biggestExpense.dateKey ? formatDate(data.biggestExpense.dateKey) : "";
  const biggestDayDate = data.biggestDayKey ? formatDate(data.biggestDayKey) : "";
  const busiestDate = data.busiestDay ? formatDate(data.busiestDay) : "";

  return `
    <div class="wrapup-year-badge">${data.year} Records</div>
    <div class="wrapup-slide-emoji">🏅</div>
    <div class="wrapup-slide-title">Record Breakers</div>
    <div class="wrapup-records__list">
      <div class="wrapup-records__card">
        <div class="wrapup-records__card-header">
          <span class="wrapup-records__card-emoji">💸</span>
          <span class="wrapup-records__card-title">Biggest Single Expense</span>
        </div>
        <div class="wrapup-records__card-value">${fmt(data.biggestExpense.amount)}</div>
        <div class="wrapup-records__card-sub">${esc(data.biggestExpense.description || data.biggestExpense.category || "")} · ${biggestDate}</div>
      </div>
      <div class="wrapup-records__card">
        <div class="wrapup-records__card-header">
          <span class="wrapup-records__card-emoji">🔥</span>
          <span class="wrapup-records__card-title">Highest Spending Day</span>
        </div>
        <div class="wrapup-records__card-value">${fmt(data.biggestDayTotal)}</div>
        <div class="wrapup-records__card-sub">${biggestDayDate}</div>
      </div>
      <div class="wrapup-records__card">
        <div class="wrapup-records__card-header">
          <span class="wrapup-records__card-emoji">⚡</span>
          <span class="wrapup-records__card-title">Busiest Day</span>
        </div>
        <div class="wrapup-records__card-value">${data.busiestDayCount} entries</div>
        <div class="wrapup-records__card-sub">${busiestDate}</div>
      </div>
    </div>
  `;
}

function buildPatternsSlide(data, fmt) {
  return `
    <div class="wrapup-year-badge">${data.year} Patterns</div>
    <div class="wrapup-slide-emoji">🔍</div>
    <div class="wrapup-slide-title">Your Spending DNA</div>
    <div class="wrapup-patterns__versus">
      <div class="wrapup-patterns__side">
        <div class="wrapup-patterns__side-emoji">💼</div>
        <div class="wrapup-patterns__side-label">Weekdays</div>
        <div class="wrapup-patterns__side-value">${fmt(data.avgWeekday)}<small>/day</small></div>
      </div>
      <div class="wrapup-patterns__vs">VS</div>
      <div class="wrapup-patterns__side">
        <div class="wrapup-patterns__side-emoji">🎉</div>
        <div class="wrapup-patterns__side-label">Weekends</div>
        <div class="wrapup-patterns__side-value">${fmt(data.avgWeekend)}<small>/day</small></div>
      </div>
    </div>
    <div class="wrapup-patterns__fact">
      <span>📅</span>
      <span><strong>${data.topSpendDay}s</strong> are your most expensive day of the week</span>
    </div>
  `;
}

function buildDisciplineSlide(data) {
  return `
    <div class="wrapup-year-badge">${data.year} Discipline</div>
    <div class="wrapup-slide-emoji">💎</div>
    <div class="wrapup-slide-title">Tracking Mastery</div>
    <div class="wrapup-slide-subtitle">Your consistency tells a powerful story</div>
    <div class="wrapup-discipline__stats">
      <div class="wrapup-discipline__stat">
        <div class="wrapup-discipline__stat-emoji">📱</div>
        <div class="wrapup-discipline__stat-value">${data.totalTrackedDays}</div>
        <div class="wrapup-discipline__stat-label">Days Tracked</div>
      </div>
      <div class="wrapup-discipline__stat">
        <div class="wrapup-discipline__stat-emoji">🔥</div>
        <div class="wrapup-discipline__stat-value">${data.longestStreak}</div>
        <div class="wrapup-discipline__stat-label">Longest Streak</div>
      </div>
      <div class="wrapup-discipline__stat">
        <div class="wrapup-discipline__stat-emoji">🧘</div>
        <div class="wrapup-discipline__stat-value">${data.noSpendDays}</div>
        <div class="wrapup-discipline__stat-label">No-Spend Days</div>
      </div>
      <div class="wrapup-discipline__stat">
        <div class="wrapup-discipline__stat-emoji">📝</div>
        <div class="wrapup-discipline__stat-value">${data.totalTransactions}</div>
        <div class="wrapup-discipline__stat-label">Total Entries</div>
      </div>
    </div>
  `;
}

function buildPersonalitySlide(data, esc) {
  const p = data.personality;
  return `
    <div class="wrapup-year-badge">${data.year} Personality</div>
    <div class="wrapup-slide-title">You Are...</div>
    <div class="wrapup-personality__card" style="background:${p.color}">
      <div class="wrapup-personality__emoji">${p.emoji}</div>
      <div class="wrapup-personality__title">${esc(p.title)}</div>
      <div class="wrapup-personality__title-ta">${esc(p.titleTA)}</div>
      <div class="wrapup-personality__desc">${esc(p.description)}</div>
      <div class="wrapup-personality__tip">${esc(p.tip)}</div>
    </div>
  `;
}

function buildFunFactsSlide(data, esc) {
  const items = data.funFacts.map((fact) =>
    `<div class="wrapup-funfacts__item">
      <span class="wrapup-funfacts__emoji">${fact.emoji}</span>
      <span class="wrapup-funfacts__text">${esc(fact.text)}</span>
    </div>`
  ).join("");

  return `
    <div class="wrapup-year-badge">${data.year} Fun Facts</div>
    <div class="wrapup-slide-emoji">🎯</div>
    <div class="wrapup-slide-title">Did You Know?</div>
    <div class="wrapup-funfacts__list">${items}</div>
  `;
}

function buildClosingSlide(data, esc) {
  const closing = getClosingMessage(data.savingsRate, data.totalTrackedDays);
  const nextYear = data.year + 1;

  return `
    <div class="wrapup-slide-emoji" style="font-size:4rem">${closing.emoji}</div>
    <div class="wrapup-slide-title">That's a Wrap!</div>
    <div class="wrapup-closing__message">${esc(closing.text)}</div>
    <div class="wrapup-closing__year-next">${nextYear}</div>
    <div class="wrapup-closing__cta">Here's to an even better year! 🚀</div>
  `;
}

function goToWrapupSlide(index) {
  const slides = document.querySelectorAll(".year-wrapup__slide");
  const dots = document.querySelectorAll(".year-wrapup__dot");
  const progressBar = document.getElementById("wrapupProgressBar");

  if (index < 0 || index >= slides.length) return;

  const goingForward = index > _wrapupCurrentSlide;

  // Exit current slide
  slides[_wrapupCurrentSlide].classList.remove("year-wrapup__slide--active");
  slides[_wrapupCurrentSlide].classList.add(
    goingForward ? "year-wrapup__slide--exit-left" : ""
  );

  // Clear transition classes after animation
  setTimeout(() => {
    slides[_wrapupCurrentSlide]?.classList.remove("year-wrapup__slide--exit-left");
  }, 500);

  _wrapupCurrentSlide = index;

  // Enter new slide
  slides[index].classList.add("year-wrapup__slide--active");

  // Update dots
  dots.forEach((dot, i) => {
    dot.classList.toggle("year-wrapup__dot--active", i === index);
  });

  // Update progress bar
  if (progressBar) {
    const progress = ((index + 1) / slides.length) * 100;
    progressBar.style.width = `${progress}%`;
  }

  updateWrapupNav();

  // Confetti on personality and closing slides
  if (WRAPUP_SLIDES[index] === "personality" || WRAPUP_SLIDES[index] === "closing") {
    const overlay = document.getElementById("yearWrapupOverlay");
    if (overlay) {
      setTimeout(() => miniConfetti(overlay, 25), 400);
    }
  }

  haptic("light");
}

function updateWrapupNav() {
  const prevBtn = document.getElementById("wrapupPrevBtn");
  const nextBtn = document.getElementById("wrapupNextBtn");
  if (prevBtn) prevBtn.disabled = _wrapupCurrentSlide === 0;
  if (nextBtn) nextBtn.disabled = _wrapupCurrentSlide === WRAPUP_SLIDES.length - 1;
}

// Year Wrap-up event listeners (initialized once)
function initYearWrapupListeners() {
  const closeBtn = document.getElementById("wrapupCloseBtn");
  const prevBtn = document.getElementById("wrapupPrevBtn");
  const nextBtn = document.getElementById("wrapupNextBtn");
  const overlay = document.getElementById("yearWrapupOverlay");

  if (closeBtn) closeBtn.addEventListener("click", closeYearWrapup);
  if (prevBtn) prevBtn.addEventListener("click", () => goToWrapupSlide(_wrapupCurrentSlide - 1));
  if (nextBtn) nextBtn.addEventListener("click", () => goToWrapupSlide(_wrapupCurrentSlide + 1));

  // Keyboard navigation
  if (overlay) {
    overlay.addEventListener("keydown", (e) => {
      if (e.key === "Escape") closeYearWrapup();
      else if (e.key === "ArrowRight" || e.key === " ") {
        e.preventDefault();
        goToWrapupSlide(_wrapupCurrentSlide + 1);
      } else if (e.key === "ArrowLeft") {
        e.preventDefault();
        goToWrapupSlide(_wrapupCurrentSlide - 1);
      }
    });

    // Touch swipe navigation
    let touchStartX = 0;
    let touchEndX = 0;

    overlay.addEventListener("touchstart", (e) => {
      touchStartX = e.changedTouches[0].screenX;
    }, { passive: true });

    overlay.addEventListener("touchend", (e) => {
      touchEndX = e.changedTouches[0].screenX;
      const diff = touchStartX - touchEndX;
      if (Math.abs(diff) > 50) {
        if (diff > 0) goToWrapupSlide(_wrapupCurrentSlide + 1); // Swipe left = next
        else goToWrapupSlide(_wrapupCurrentSlide - 1); // Swipe right = prev
      }
    }, { passive: true });
  }
}

// ══════════════════════════════════════════════════════════════════════════════
//  SMART START — New Year Forecast & Goal-setting Experience
// ══════════════════════════════════════════════════════════════════════════════

let _ssData = null;
let _ssCurrentSlide = 0;

function renderSmartStartBanner() {
  const banner = document.getElementById("smartStartBanner");
  const yearEl = document.getElementById("smartStartBannerYear");
  if (!banner) return;

  if (!shouldShowSmartStart()) {
    banner.classList.add("hidden");
    return;
  }

  const newYear = new Date().getFullYear();
  if (yearEl) yearEl.textContent = newYear;

  banner.classList.remove("hidden");

  // Click to open
  banner.onclick = () => openSmartStart(newYear);
}

function openSmartStart(year) {
  const overlay = document.getElementById("smartStartOverlay");
  if (!overlay) return;

  _ssData = generateSmartStart(cachedExpenses, cachedAccounts, cachedBudgets, year);
  if (!_ssData.hasData) {
    showToast("Not enough data yet — keep tracking this month! 📊", "info");
    return;
  }

  renderSmartStartSlides();
  overlay.hidden = false;
  document.body.style.overflow = "hidden";
  _ssCurrentSlide = 0;
  goToSmartStartSlide(0);
  overlay.focus();
  haptic("medium");
}

function closeSmartStart() {
  const overlay = document.getElementById("smartStartOverlay");
  if (!overlay) return;
  overlay.hidden = true;
  document.body.style.overflow = "";
}

function renderSmartStartSlides() {
  const container = document.getElementById("ssSlides");
  const dotsContainer = document.getElementById("ssDots");
  if (!container || !_ssData) return;

  const slidesHtml = SMART_START_SLIDES.map((slideKey) => {
    let content = "";
    switch (slideKey) {
      case "welcome": content = buildSSWelcomeSlide(); break;
      case "recap": content = buildSSRecapSlide(); break;
      case "budgets": content = buildSSBudgetsSlide(); break;
      case "prediction": content = buildSSPredictionSlide(); break;
      case "goal": content = buildSSGoalSlide(); break;
      case "fortune": content = buildSSFortuneSlide(); break;
    }
    return `<div class="smart-start__slide" data-slide="${slideKey}">${content}</div>`;
  }).join("");

  container.innerHTML = slidesHtml;

  if (dotsContainer) {
    dotsContainer.innerHTML = SMART_START_SLIDES.map(
      (_, i) => `<span class="smart-start__dot${i === 0 ? " active" : ""}" data-index="${i}"></span>`
    ).join("");
  }
}

function buildSSWelcomeSlide() {
  return `
    <div class="ss-welcome__sparkle">🎆</div>
    <div class="ss-welcome__year">${_ssData.year}</div>
    <div class="ss-slide-title">Happy New Year!</div>
    <div class="ss-welcome__tagline">Un financial journey-ku oru Smart Start kudupom 🚀</div>
  `;
}

function buildSSRecapSlide() {
  const d = _ssData;
  const savingsClass = d.lastYearSavings >= 0 ? "ss-recap__stat--savings" : "ss-recap__stat--savings-neg";
  return `
    <div class="ss-slide-title">${d.lastYear} Quick Recap</div>
    <div class="ss-slide-subtitle">Last year at a glance</div>
    <div class="ss-recap__grid">
      <div class="ss-recap__stat">
        <span class="ss-recap__stat-value">${escapeHtml(formatMoney(d.lastYearIncome))}</span>
        <span class="ss-recap__stat-label">Income</span>
      </div>
      <div class="ss-recap__stat">
        <span class="ss-recap__stat-value">${escapeHtml(formatMoney(d.lastYearSpent))}</span>
        <span class="ss-recap__stat-label">Spent</span>
      </div>
      <div class="ss-recap__stat ${savingsClass}">
        <span class="ss-recap__stat-value">${escapeHtml(formatMoney(Math.abs(d.lastYearSavings)))}</span>
        <span class="ss-recap__stat-label">${d.lastYearSavings >= 0 ? "Saved 🎉" : "Shortfall"}</span>
      </div>
      <div class="ss-recap__stat">
        <span class="ss-recap__stat-value">${d.lastYearSavingsRate}%</span>
        <span class="ss-recap__stat-label">Savings Rate</span>
      </div>
    </div>
  `;
}

function buildSSBudgetsSlide() {
  const d = _ssData;
  const suggestions = d.budgetSuggestions?.suggestions || [];
  if (!suggestions.length) {
    return `
      <div class="ss-slide-title">Smart Budgets</div>
      <div class="ss-slide-subtitle">Not enough history for budget suggestions yet</div>
    `;
  }
  const list = suggestions.slice(0, 6).map((s) =>
    `<div class="ss-budget-item">
      <span class="ss-budget-item__cat">${escapeHtml(s.category)}</span>
      <span class="ss-budget-item__amount">${escapeHtml(formatMoney(s.suggestedAmount))}/mo</span>
    </div>`
  ).join("");

  const total = suggestions.reduce((s, b) => s + b.suggestedAmount, 0);

  return `
    <div class="ss-slide-title">🎯 Smart Budget Plan</div>
    <div class="ss-slide-subtitle">Auto-calculated from your spending patterns</div>
    <div class="ss-budgets__list">${list}</div>
    <div class="ss-budgets__total">Total: ${escapeHtml(formatMoney(total))}/month</div>
    <button class="ss-budgets__apply-btn" id="ssApplyBudgets">✨ Apply All Budgets</button>
  `;
}

function buildSSPredictionSlide() {
  const d = _ssData;
  const predictions = d.monthlyPredictions || [];
  const maxPred = Math.max(...predictions.map((p) => p.predicted), 1);

  const bars = predictions.map((p) => {
    const h = Math.max(4, Math.round((p.predicted / maxPred) * 100));
    return `
      <div class="ss-prediction__bar-wrap">
        <div class="ss-prediction__bar" style="height:${h}%"></div>
        <span class="ss-prediction__bar-label">${p.monthName.slice(0, 3)}</span>
      </div>`;
  }).join("");

  return `
    <div class="ss-slide-title">📈 ${d.year} Spending Forecast</div>
    <div class="ss-slide-subtitle">Based on your ${d.lastYear} spending pattern × 5% improvement</div>
    <div class="ss-prediction__chart">${bars}</div>
    <div class="ss-prediction__summary">
      <div class="ss-prediction__total">${escapeHtml(formatMoney(d.predictedAnnualSpend))}</div>
      <div class="ss-prediction__total-label">Predicted annual spend</div>
    </div>
  `;
}

function buildSSGoalSlide() {
  const d = _ssData;
  const monthlyGoal = d.suggestedSavingsGoal > 0 ? Math.round(d.suggestedSavingsGoal / 12) : 0;

  return `
    <div class="ss-slide-title">🏆 Savings Goal</div>
    <div class="ss-slide-subtitle">Stretch target for ${d.year}</div>
    <div class="ss-goal__current">
      Last year savings rate: <strong>${d.lastYearSavingsRate}%</strong>
      → Target: <strong>${d.suggestedSavingsRate}%</strong>
    </div>
    <div class="ss-glass-card">
      <div class="ss-goal__target">
        <span class="ss-goal__target-value">${escapeHtml(formatMoney(d.suggestedSavingsGoal))}</span>
        <span class="ss-goal__target-label">Annual savings goal (${escapeHtml(formatMoney(monthlyGoal))}/month)</span>
      </div>
    </div>
    <div class="ss-goal__tip">
      💡 Tip: Small daily savings compound amazingly — even ₹100/day = ₹36,500/year!
    </div>
  `;
}

function buildSSFortuneSlide() {
  const d = _ssData;
  const f = d.fortune;
  if (!f) {
    return `
      <div class="ss-slide-title">🔮 Financial Fortune</div>
      <div class="ss-slide-subtitle">Keep tracking to unlock your fortune!</div>
    `;
  }

  return `
    <div class="ss-slide-title">🔮 Financial Fortune</div>
    <div class="ss-slide-subtitle">What the stars say about your ${d.year}</div>
    <div class="ss-fortune__card">
      <div class="ss-fortune__icon">${f.title.split(" ")[0]}</div>
      <div class="ss-fortune__title">${escapeHtml(f.title.replace(/^[^\s]+\s/, ""))}</div>
      <div class="ss-fortune__prediction">${escapeHtml(f.prediction)}</div>
      <div class="ss-fortune__meta">
        <span>Lucky month: <strong>${escapeHtml(f.luckyMonth)}</strong></span>
        <span>Focus: <strong>${escapeHtml(f.luckyCategory)}</strong></span>
      </div>
    </div>
  `;
}

function goToSmartStartSlide(index) {
  if (index < 0 || index >= SMART_START_SLIDES.length) return;
  _ssCurrentSlide = index;

  const slides = document.querySelectorAll(".smart-start__slide");
  slides.forEach((slide, i) => {
    slide.classList.toggle("active", i === index);
    if (i < index) {
      slide.style.transform = "translateX(-60px)";
    } else if (i > index) {
      slide.style.transform = "translateX(60px)";
    }
  });

  const dots = document.querySelectorAll(".smart-start__dot");
  dots.forEach((dot, i) => dot.classList.toggle("active", i === index));

  const progressBar = document.getElementById("ssProgressBar");
  if (progressBar) {
    progressBar.style.width = `${((index + 1) / SMART_START_SLIDES.length) * 100}%`;
  }

  const prevBtn = document.getElementById("ssPrevBtn");
  const nextBtn = document.getElementById("ssNextBtn");
  if (prevBtn) prevBtn.disabled = index === 0;
  if (nextBtn) nextBtn.disabled = index === SMART_START_SLIDES.length - 1;

  // Wire up the Apply Budgets button on the budgets slide
  if (SMART_START_SLIDES[index] === "budgets") {
    const applyBtn = document.getElementById("ssApplyBudgets");
    if (applyBtn && !applyBtn.dataset.wired) {
      applyBtn.dataset.wired = "1";
      applyBtn.addEventListener("click", async () => {
        applyBtn.disabled = true;
        applyBtn.textContent = "Applying...";
        const suggestions = _ssData.budgetSuggestions?.suggestions || [];
        const { applied } = await applySmartBudgets(suggestions, putBudget, cachedBudgets);
        if (applied > 0) {
          cachedBudgets = await getAllBudgets();
          applyBtn.textContent = `✅ ${applied} budgets set!`;
          miniConfetti(applyBtn.parentElement, 25);
          haptic("success");
        } else {
          applyBtn.textContent = "Already set!";
        }
      }, { once: true });
    }
  }

  // Haptic on fortune slide
  if (SMART_START_SLIDES[index] === "fortune") {
    haptic("success");
  }
}

function initSmartStartListeners() {
  const closeBtn = document.getElementById("ssCloseBtn");
  const prevBtn = document.getElementById("ssPrevBtn");
  const nextBtn = document.getElementById("ssNextBtn");
  const overlay = document.getElementById("smartStartOverlay");

  if (closeBtn) closeBtn.addEventListener("click", closeSmartStart);
  if (prevBtn) prevBtn.addEventListener("click", () => goToSmartStartSlide(_ssCurrentSlide - 1));
  if (nextBtn) nextBtn.addEventListener("click", () => goToSmartStartSlide(_ssCurrentSlide + 1));

  // Keyboard navigation
  if (overlay) {
    overlay.addEventListener("keydown", (e) => {
      if (e.key === "Escape") closeSmartStart();
      else if (e.key === "ArrowRight" || e.key === " ") {
        e.preventDefault();
        goToSmartStartSlide(_ssCurrentSlide + 1);
      } else if (e.key === "ArrowLeft") {
        e.preventDefault();
        goToSmartStartSlide(_ssCurrentSlide - 1);
      }
    });

    // Touch swipe
    let touchStartX = 0;
    overlay.addEventListener("touchstart", (e) => {
      touchStartX = e.changedTouches[0].screenX;
    }, { passive: true });

    overlay.addEventListener("touchend", (e) => {
      const diff = touchStartX - e.changedTouches[0].screenX;
      if (Math.abs(diff) > 50) {
        if (diff > 0) goToSmartStartSlide(_ssCurrentSlide + 1);
        else goToSmartStartSlide(_ssCurrentSlide - 1);
      }
    }, { passive: true });
  }
}

// ── Install Promotion Banner ─────────────────────────────────────────────────
const INSTALL_BANNER_DISMISSED_KEY = "install_banner_dismissed";
const INSTALL_BANNER_MIN_ENTRIES = 3; // show only after user is invested

function renderInstallBanner() {
  const banner = document.getElementById("installBanner");
  if (!banner) return;

  // Don't show if: no install prompt, already dismissed, already installed (standalone)
  const isStandalone = window.matchMedia("(display-mode: standalone)").matches || window.navigator.standalone;
  const isDismissed = localStorage.getItem(INSTALL_BANNER_DISMISSED_KEY) === "true";
  const hasEnoughEntries = cachedExpenses.filter((e) => !e.deleted).length >= INSTALL_BANNER_MIN_ENTRIES;

  if (!installPrompt || isDismissed || isStandalone || !hasEnoughEntries) {
    banner.classList.add("hidden");
    banner.innerHTML = "";
    return;
  }

  banner.innerHTML =
    `<div class="install-banner__glow"></div>` +
    `<div class="install-banner__content">` +
      `<div class="install-banner__icon-wrap">` +
        `<span class="install-banner__icon">📱</span>` +
      `</div>` +
      `<div class="install-banner__text">` +
        `<strong class="install-banner__title">Install for the best experience</strong>` +
        `<p class="install-banner__sub">Works offline • Instant access • No app store needed</p>` +
      `</div>` +
    `</div>` +
    `<div class="install-banner__actions">` +
      `<button class="install-banner__cta" id="installBannerCta">` +
        `<svg width="16" height="16" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.5" stroke-linecap="round"><path d="M21 15v4a2 2 0 0 1-2 2H5a2 2 0 0 1-2-2v-4"/><polyline points="7 10 12 15 17 10"/><line x1="12" y1="15" x2="12" y2="3"/></svg>` +
        `Install App` +
      `</button>` +
      `<button class="install-banner__dismiss" id="installBannerDismiss" aria-label="Dismiss">Maybe later</button>` +
    `</div>`;

  banner.classList.remove("hidden");

  // Install CTA handler
  const ctaBtn = document.getElementById("installBannerCta");
  if (ctaBtn) {
    ctaBtn.addEventListener("click", async () => {
      if (installPrompt) {
        ctaBtn.textContent = "Installing...";
        ctaBtn.disabled = true;
        installPrompt.prompt();
        const result = await installPrompt.userChoice;
        installPrompt = null;
        if (result.outcome === "accepted") {
          banner.style.transition = "opacity 0.4s ease, transform 0.4s ease";
          banner.style.opacity = "0";
          banner.style.transform = "scale(0.95)";
          setTimeout(() => banner.classList.add("hidden"), 400);
          showToast("🎉 App installed! You're all set!", "success");
        } else {
          ctaBtn.textContent = "Install App";
          ctaBtn.disabled = false;
        }
      }
    }, { once: true });
  }

  // Dismiss handler
  const dismissBtn = document.getElementById("installBannerDismiss");
  if (dismissBtn) {
    dismissBtn.addEventListener("click", () => {
      localStorage.setItem(INSTALL_BANNER_DISMISSED_KEY, "true");
      banner.style.transition = "max-height 0.35s ease, opacity 0.3s ease, margin 0.35s ease, padding 0.35s ease";
      banner.style.maxHeight = banner.scrollHeight + "px";
      banner.style.overflow = "hidden";
      requestAnimationFrame(() => {
        banner.style.maxHeight = "0";
        banner.style.opacity = "0";
        banner.style.marginBottom = "0";
        banner.style.padding = "0 16px";
      });
      banner.addEventListener("transitionend", () => banner.classList.add("hidden"), { once: true });
    }, { once: true });
  }
}

// ── Auto-Budget Generation ─────────────────────────────────────────────────
let _autoBudgetAppliedThisSession = false;

async function tryAutoGenerateBudgets() {
  // Only auto-generate if no budgets exist and we have enough data
  if (cachedBudgets.length > 0 || _autoBudgetAppliedThisSession) return;

  const result = generateSmartBudgets(cachedExpenses, cachedBudgets);
  if (!result.hasEnoughData || result.suggestions.length < 2) return;

  // Apply auto-budgets silently
  const { applied } = await applySmartBudgets(result.suggestions, putBudget, cachedBudgets);
  if (applied > 0) {
    _autoBudgetAppliedThisSession = true;
    // Refresh budgets cache
    cachedBudgets = await getAllBudgets();
    renderBudgets();
    showToast(`🎯 Smart budgets set! ${applied} categories — based on your spending pattern`, "success", 4000);
  }
}

// ── Budget Rendering ────────────────────────────────────────────────────────
function renderBudgets() {
  if (!el.budgetList) return;
  if (!cachedBudgets.length) {
    // Check if we can suggest auto-budgets
    const smartResult = generateSmartBudgets(cachedExpenses, []);
    if (smartResult.hasEnoughData && smartResult.suggestions.length >= 2) {
      el.budgetList.innerHTML = `
        <div class="auto-budget-suggestion">
          <div class="auto-budget-suggestion__header">
            <span class="auto-budget-suggestion__icon">🤖</span>
            <div>
              <strong class="auto-budget-suggestion__title">Smart Budgets Available!</strong>
              <p class="auto-budget-suggestion__sub">Based on your spending, we can auto-set ${smartResult.suggestions.length} category budgets — total ${escapeHtml(formatMoney(smartResult.totalSuggested))}/month</p>
            </div>
          </div>
          <div class="auto-budget-suggestion__preview">
            ${smartResult.suggestions.slice(0, 4).map((s) =>
              `<span class="auto-budget-suggestion__chip">${escapeHtml(s.category)} · ${escapeHtml(formatMoney(s.suggestedAmount))}</span>`
            ).join("")}
            ${smartResult.suggestions.length > 4 ? `<span class="auto-budget-suggestion__chip auto-budget-suggestion__chip--more">+${smartResult.suggestions.length - 4} more</span>` : ""}
          </div>
          <div class="auto-budget-suggestion__actions">
            <button class="small-btn primary-btn" id="applyAutoBudgets">✨ Apply Smart Budgets</button>
            <button class="small-btn" id="skipAutoBudgets">Set Manually</button>
          </div>
        </div>`;

      const applyBtn = document.getElementById("applyAutoBudgets");
      const skipBtn = document.getElementById("skipAutoBudgets");
      if (applyBtn) {
        applyBtn.addEventListener("click", async () => {
          applyBtn.disabled = true;
          applyBtn.textContent = "Applying...";
          const { applied } = await applySmartBudgets(smartResult.suggestions, putBudget, []);
          if (applied > 0) {
            cachedBudgets = await getAllBudgets();
            renderBudgets();
            showToast(`🎯 ${applied} smart budgets applied!`, "success");
            miniConfetti(el.budgetList, 20);
            haptic("success");
          }
        }, { once: true });
      }
      if (skipBtn) {
        skipBtn.addEventListener("click", () => openBudgetModal(), { once: true });
      }
    } else {
      el.budgetList.innerHTML = '<p class="budget-list__empty">No budgets set. Tap "+ Set Budget" to add one.</p>';
    }
    renderBudgetAlert([]);
    return;
  }

  const month = currentMonthKey();
  const visible = getVisibleExpenses();
  const budgetData = [];

  el.budgetList.innerHTML = cachedBudgets
    .map((budget) => {
      const spent = visible
        .filter(
          (item) =>
            normalizeType(item.type) === "debit" &&
            item.category === budget.category &&
            String(item.dateKey).startsWith(month)
        )
        .reduce((sum, item) => sum + Number(item.amount), 0);
      const percent = budget.amount > 0 ? Math.round((spent / budget.amount) * 100) : 0;
      const statusClass = percent > 100 ? "budget-over" : percent >= 75 ? "budget-warning" : "";
      const barWidth = Math.min(percent, 100);
      budgetData.push({ category: budget.category, spent, limit: budget.amount, percent });
      // Mini compassion message for items near/over budget
      let miniCompassion = "";
      if (percent >= 75) {
        const compassion = getBudgetCompassion({ category: budget.category, percent, spent, limit: budget.amount });
        if (compassion) {
          miniCompassion = `<div class="budget-item__compassion">${escapeHtml(compassion.message)}</div>`;
        }
      }
      return `
      <div class="budget-item ${statusClass}" data-budget-id="${escapeHtml(budget.id)}">
        <div class="budget-item__header">
          <span class="budget-item__category">${escapeHtml(budget.category)}${budget.autoGenerated ? ' <span class="budget-auto-tag">🤖 Smart</span>' : ''}</span>
          <span class="budget-item__amounts">${escapeHtml(formatMoney(spent))} / ${escapeHtml(formatMoney(budget.amount))}</span>
        </div>
        <div class="budget-bar">
          <div class="budget-fill ${statusClass}" style="width:${barWidth}%"></div>
        </div>
        ${miniCompassion}
        <div class="budget-item__footer">
          <span class="budget-item__percent">${percent}%</span>
          <button class="small-btn danger" data-action="delete-budget" data-budget-id="${escapeHtml(budget.id)}">Remove</button>
        </div>
      </div>
    `;
    })
    .join("");
  applyStagger(el.budgetList, ".budget-item");

  renderBudgetAlert(budgetData);

  // Update mini progress bar in collapsed toggle
  const miniBar = document.querySelector("#budgetMiniBar");
  const miniFill = document.querySelector("#budgetMiniFill");
  const hint = document.querySelector("#budgetToggleHint");
  if (miniBar && miniFill && budgetData.length) {
    const totalBudget = budgetData.reduce((s, b) => s + b.limit, 0);
    const totalSpent = budgetData.reduce((s, b) => s + b.spent, 0);
    const overallPct = totalBudget > 0 ? Math.min(Math.round((totalSpent / totalBudget) * 100), 100) : 0;
    miniBar.classList.add("dash-section__mini-bar--visible");
    miniFill.style.width = `${overallPct}%`;
    miniFill.className = "dash-section__mini-fill" +
      (overallPct >= 90 ? " dash-section__mini-fill--danger" : overallPct >= 70 ? " dash-section__mini-fill--warning" : "");
    if (hint) hint.textContent = `${formatMoney(totalSpent)} of ${formatMoney(totalBudget)}`;
  } else if (miniBar) {
    miniBar.classList.remove("dash-section__mini-bar--visible");
    if (hint) hint.textContent = "";
  }
}

function renderBudgetAlert(budgetData) {
  // Compassion messages now show inline per budget item (see renderBudgets).
  // The standalone alert card is hidden — it was too intrusive on the dashboard.
  const alertCard = document.querySelector("#budgetAlertCard");
  if (alertCard) alertCard.classList.add("hidden");
}

// ── Recurring Transactions (Dashboard) ─────────────────────────────────────
function renderRecurring() {
  const list = document.querySelector("#recurringList");
  if (!list) return;

  const active = cachedRecurring.filter((r) => !r.paused && !r.deleted);
  const paused = cachedRecurring.filter((r) => r.paused && !r.deleted);

  const recurHint = document.querySelector("#recurringToggleHint");
  if (recurHint) {
    if (active.length > 0) {
      recurHint.textContent = `${active.length} upcoming payment${active.length !== 1 ? "s" : ""}`;
    } else {
      recurHint.textContent = "";
    }
  }

  if (!active.length && !paused.length) {
    list.innerHTML = renderEmptyState(
      "recurring",
      "No recurring transactions yet. Use the <strong>Repeat</strong> option when adding a transaction.",
      { allowHtml: true }
    );
    return;
  }

  let html = "";
  for (const item of [...active, ...paused]) {
    const isPaused = item.paused;
    const freqLabel = item.frequency.charAt(0).toUpperCase() + item.frequency.slice(1);
    const nextDate = item.nextOccurrence || "—";
    html += `
      <div class="recurring-item ${isPaused ? "recurring-item--paused" : ""}" data-recurring-id="${escapeHtml(item.id)}">
        <div class="recurring-item__info">
          <strong class="recurring-item__desc">${escapeHtml(item.description || item.category)}</strong>
          <span class="recurring-item__meta">${escapeHtml(formatMoney(item.amount))} • ${escapeHtml(freqLabel)} • Next: ${escapeHtml(nextDate)}</span>
        </div>
        <div class="recurring-item__actions">
          <button type="button" class="small-btn" data-action="${isPaused ? "resume" : "pause"}-recurring">${isPaused ? "Resume" : "Pause"}</button>
          <button type="button" class="small-btn danger" data-action="delete-recurring">Delete</button>
        </div>
      </div>
    `;
  }
  list.innerHTML = html;
}

// ── Notification Setup Guide ─────────────────────────────────────────────────
// Shows a one-time guide (in Tamil) after notification permission is granted,
// explaining how to get reliable background notifications on Android.

function showNotificationSetupGuide() {
  // Only show once
  const guideKey = "notif-setup-guide-shown";
  if (localStorage.getItem(guideKey)) return;
  localStorage.setItem(guideKey, "1");

  const overlay = document.createElement("div");
  overlay.className = "notif-guide-overlay";
  overlay.innerHTML = `
    <div class="notif-guide">
      <div class="notif-guide__header">
        <span class="notif-guide__icon">🔔</span>
        <h3 class="notif-guide__title">Notification Setup</h3>
      </div>
      <div class="notif-guide__body">
        <p class="notif-guide__success">✅ Notifications enabled!</p>

        <p class="notif-guide__info">
          Thanneer murai reminder <strong>app open pannaama varum</strong> —
          but phone la oru setting change pannanum for best results:
        </p>

        <div class="notif-guide__steps">
          <div class="notif-guide__step">
            <span class="notif-guide__step-num">1</span>
            <div>
              <strong>Battery Optimization Off pannunga</strong>
              <p>Settings → Apps → Chrome (or this PWA) → Battery → <strong>"Unrestricted"</strong> select pannunga</p>
            </div>
          </div>
          <div class="notif-guide__step">
            <span class="notif-guide__step-num">2</span>
            <div>
              <strong>App ah Home Screen la add pannunga</strong>
              <p>Already install pannirundha 👍 — installed PWA kku Chrome nalla priority kudukkum</p>
            </div>
          </div>
          <div class="notif-guide__step">
            <span class="notif-guide__step-num">3</span>
            <div>
              <strong>Chrome ah background la run panna vidunga</strong>
              <p>Chrome ah "Recent Apps" la irundhu swipe pannaadheenga — background la irundhaalum reminder varum</p>
            </div>
          </div>
        </div>

        <div class="notif-guide__note notif-guide__note--push">
          <strong>🚀 Push Notifications Active!</strong><br>
          App 10 days open pannaama irundhaalum reminder varum!
          Cloudflare push server daily reminder anuppum — WhatsApp maathiri.
        </div>

        <div class="notif-guide__note">
          <strong>📌 Tip:</strong> Best results kku, mealae ulla battery settings follow pannunga.
          Push notification + battery unrestricted = <strong>100% reliable</strong>.
        </div>
      </div>
      <button type="button" class="notif-guide__close">Got it! 👍</button>
    </div>
  `;

  document.body.appendChild(overlay);
  requestAnimationFrame(() => overlay.classList.add("notif-guide-overlay--visible"));

  const close = () => {
    overlay.classList.remove("notif-guide-overlay--visible");
    setTimeout(() => overlay.remove(), 300);
  };
  overlay.querySelector(".notif-guide__close").addEventListener("click", close);
  overlay.addEventListener("click", (e) => { if (e.target === overlay) close(); });
}

// ── Water Rotation (Thanneer Murai) ────────────────────────────────────────
function renderWaterRotations() {
  const list = document.querySelector("#waterRotationList");
  if (!list) return;

  const hint = document.querySelector("#waterRotationToggleHint");
  const active = cachedWaterRotations.filter((r) => r.active && !r.deleted);

  if (hint) {
    const todayCount = active.filter((r) => isReminderDueToday(r)).length;
    if (todayCount > 0) {
      hint.textContent = `${todayCount} today!`;
      hint.style.color = "#3b82f6";
      hint.style.fontWeight = "600";
    } else if (active.length > 0) {
      const nextRotation = active
        .filter((r) => r.nextDate) // Guard against missing nextDate
        .sort((a, b) => a.nextDate.localeCompare(b.nextDate))[0];
      if (nextRotation) {
        hint.textContent = `Next: ${formatRelativeDate(nextRotation.nextDate)}`;
      } else {
        hint.textContent = "No upcoming rotations";
      }
      hint.style.color = "";
      hint.style.fontWeight = "";
    } else {
      hint.textContent = "";
    }
  }

  if (!active.length) {
    list.innerHTML = renderEmptyState(
      "recurring",
      "No water turns set up yet. Tap <strong>+ Add Water Turn</strong> to get started.",
      { allowHtml: true }
    );
    return;
  }

  // Show notification permission banner or status
  const notifPerm = getNotificationPermission();
  const pushSupported = isPushSupported();
  let notifBanner = "";

  if (notifPerm === "granted") {
    // Use cached push status (updated async in background)
    const pushSubscribed = pushSupported && _pushSubscribedCache;
    const todayReminders = active.filter((r) => isReminderDueToday(r));
    const hasScheduled = todayReminders.length > 0;
    const nextTime = todayReminders
      .map((r) => r.reminderTime || "17:30")
      .sort()[0];

    if (pushSubscribed) {
      // ✅ Fully configured — push is active
      const statusMsg = hasScheduled
        ? `🚀 ${nextTime} kku push reminder active — app open pannaama kooda varum!`
        : `🚀 Push notifications active — 100% reliable`;
      notifBanner = `
        <div class="water-notif-banner water-notif-banner--active water-notif-banner--push">
          <span>${statusMsg}</span>
        </div>`;
    } else if (pushSupported) {
      // 🔔 Permission granted but push NOT subscribed yet — show prominent CTA
      notifBanner = `
        <div class="water-notif-banner water-notif-banner--upgrade">
          <div class="water-notif-banner__upgrade-text">
            <span>🔔 Local reminders active</span>
            <span class="water-notif-banner__upgrade-hint">App 2+ days open pannala na reminder varaadhu</span>
          </div>
          <button type="button" class="water-notif-banner__btn water-notif-banner__btn--push" data-action="enable-water-notif">
            🚀 Enable Push
          </button>
        </div>`;
    } else {
      // Permission granted, push not available (no VAPID key / Worker URL)
      const statusMsg = hasScheduled
        ? `⏰ ${nextTime} kku reminder set aagiduchu`
        : `🔔 Background notifications active`;
      notifBanner = `
        <div class="water-notif-banner water-notif-banner--active">
          <span>${statusMsg}</span>
        </div>`;
    }
  } else if (notifPerm !== "unsupported") {
    // No permission yet — show Enable button
    notifBanner = `
      <div class="water-notif-banner">
        <span>🔔 Enable notifications — app close pannaalum reminder varum</span>
        <button type="button" class="water-notif-banner__btn" data-action="enable-water-notif">Enable</button>
      </div>`;
  }

  const today = localDateKey();
  let html = notifBanner;
  const sorted = [...active].sort((a, b) => a.nextDate.localeCompare(b.nextDate));

  for (const rot of sorted) {
    const isToday = rot.nextDate === today;
    const isPostponed = rot.status === "postponed";
    const relative = formatRelativeDate(rot.nextDate);
    const dateObj = new Date(rot.nextDate + "T00:00:00");
    const dateStr = dateObj.toLocaleDateString(appSettings.locale, {
      weekday: "short",
      day: "numeric",
      month: "short",
    });

    let badgeClass = "water-rotation-card__date-badge--upcoming";
    let badgeIcon = "📅";
    if (isToday) {
      badgeClass = "water-rotation-card__date-badge--today";
      badgeIcon = "💧";
    } else if (isPostponed) {
      badgeClass = "water-rotation-card__date-badge--postponed";
      badgeIcon = "⏭️";
    }

    let cardClass = "water-rotation-card";
    if (isToday) cardClass += " water-rotation-card--today";
    if (isPostponed) cardClass += " water-rotation-card--postponed";

    const alertHtml = isToday
      ? `<div class="water-rotation-card__alert">
           <svg width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round"><path d="M18 8A6 6 0 0 0 6 8c0 7-3 9-3 9h18s-3-2-3-9"/><path d="M13.73 21a2 2 0 0 1-3.46 0"/></svg>
           Innikku thanneer murai! Reminder at ${escapeHtml(rot.reminderTime || "17:30")}
         </div>`
      : "";

    const postponeReason = isPostponed && rot.postponeReason
      ? `<span class="water-rotation-card__cycle">⚠️ ${escapeHtml(rot.postponeReason)}</span>`
      : "";

    const historyCount = (rot.history || []).length;

    html += `
      <div class="${cardClass}" data-water-id="${escapeHtml(rot.id)}">
        <div class="water-rotation-card__top">
          <div class="water-rotation-card__info">
            <div class="water-rotation-card__name">
              <span class="water-rotation-card__name-icon">💧</span>
              ${escapeHtml(rot.name)}
            </div>
            <div class="water-rotation-card__meta">
              <span class="water-rotation-card__date-badge water-rotation-card__date-tap ${badgeClass}" data-action="edit-water" data-water-id="${escapeHtml(rot.id)}" title="Tap to change date">
                ${badgeIcon} ${escapeHtml(relative)} · ${escapeHtml(dateStr)}
              </span>
              <span class="water-rotation-card__cycle">🔄 Every ${rot.cycleDays} days</span>
              <span class="water-rotation-card__reminder water-rotation-card__date-tap" data-action="edit-water" data-water-id="${escapeHtml(rot.id)}" title="Tap to change time">🔔 ${escapeHtml(rot.reminderTime || "17:30")}</span>
              ${postponeReason}
            </div>
          </div>
        </div>
        ${alertHtml}
        <div class="water-rotation-card__bottom">
          <div class="water-rotation-card__bottom-actions">
            <button type="button" class="water-btn water-btn--done" data-action="complete-water" data-water-id="${escapeHtml(rot.id)}">✅ Done</button>
            <button type="button" class="water-btn water-btn--postpone" data-action="postpone-water" data-water-id="${escapeHtml(rot.id)}">⏭️ Postpone</button>
            ${historyCount > 0 ? `<button type="button" class="water-btn water-btn--history" data-action="water-history" data-water-id="${escapeHtml(rot.id)}">📜 ${historyCount}</button>` : ""}
          </div>
          <div class="water-rotation-card__actions">
            <button type="button" class="water-btn water-btn--edit" data-action="edit-water" data-water-id="${escapeHtml(rot.id)}" aria-label="Edit">✏️</button>
            <button type="button" class="water-btn water-btn--delete" data-action="delete-water" data-water-id="${escapeHtml(rot.id)}" aria-label="Delete">🗑️</button>
          </div>
        </div>
      </div>
    `;
  }

  list.innerHTML = html;
  applyStagger(list, ".water-rotation-card");
}

// ── Water Rotation: Add / Edit Modal ──────────────────────────────────────
function openWaterRotationModal(editId = null) {
  const modal = document.querySelector("#waterRotationModal");
  const title = document.querySelector("#waterRotationModalTitle");
  const nameInput = document.querySelector("#waterRotationName");
  const cycleInput = document.querySelector("#waterRotationCycleDays");
  const dateInput = document.querySelector("#waterRotationNextDate");
  const timeInput = document.querySelector("#waterRotationReminderTime");
  const msgEl = document.querySelector("#waterRotationModalMessage");
  if (!modal) return;

  editingWaterRotationId = editId;

  // Reset pattern chip selection
  const chips = document.querySelectorAll(".wm__pat");
  chips.forEach((c) => c.classList.remove("wm__pat--selected"));

  if (editId) {
    const rot = cachedWaterRotations.find((r) => r.id === editId);
    if (!rot) return;
    title.textContent = "Edit Water Turn";
    nameInput.value = rot.name || "";
    cycleInput.value = rot.cycleDays || 6;
    setDatePickerValue(rot.nextDate || localDateKey());
    setTimePickerValue(rot.reminderTime || "17:30");
    // Highlight matching pattern chip
    const matchChip = document.querySelector(`.wm__pat[data-cycle="${rot.cycleDays}"]`);
    if (matchChip) matchChip.classList.add("wm__pat--selected");
    else {
      const customChip = document.querySelector('.wm__pat[data-cycle="custom"]');
      if (customChip) customChip.classList.add("wm__pat--selected");
    }
  } else {
    title.textContent = "Add Water Turn";
    nameInput.value = "";
    cycleInput.value = 6;
    setDatePickerValue(localDateKey());
    setTimePickerValue("17:30");
  }

  updateCyclePreview();
  updateDatePreview();
  syncDateChipSelection();
  syncTimeChipSelection();
  if (msgEl) msgEl.textContent = "";
  modal.classList.remove("hidden");
  document.body.classList.add("modal-open");
  nameInput.focus();
}

/** Show a preview of what the next few dates look like based on cycle days */
function updateCyclePreview() {
  const preview = document.querySelector("#waterCyclePreview");
  const dateInput = document.querySelector("#waterRotationNextDate");
  const cycleInput = document.querySelector("#waterRotationCycleDays");
  if (!preview || !dateInput || !cycleInput) return;

  const nextDate = dateInput.value;
  const cycleDays = parseInt(cycleInput.value, 10);
  if (!nextDate || !cycleDays || cycleDays < 1) {
    preview.textContent = "";
    return;
  }

  const dayNames = ["Sun", "Mon", "Tue", "Wed", "Thu", "Fri", "Sat"];
  const dates = [nextDate];
  let d = nextDate;
  for (let i = 0; i < 3; i++) {
    d = calculateNextDate(d, cycleDays);
    dates.push(d);
  }

  const labels = dates.map((dt) => {
    const dateObj = new Date(dt + "T00:00:00");
    return `${dayNames[dateObj.getDay()]} ${dateObj.getDate()}/${dateObj.getMonth() + 1}`;
  });

  preview.textContent = `Preview: ${labels.join(" → ")}`;
}

/** Show a friendly label for the selected date */
function updateDatePreview() {
  const preview = document.querySelector("#waterDatePreview");
  const dateInput = document.querySelector("#waterRotationNextDate");
  if (!preview || !dateInput || !dateInput.value) { if (preview) preview.textContent = ""; return; }

  const dateObj = new Date(dateInput.value + "T00:00:00");
  const dayStr = dateObj.toLocaleDateString(appSettings.locale, {
    weekday: "long",
    day: "numeric",
    month: "long",
    year: "numeric",
  });
  const relative = formatRelativeDate(dateInput.value);
  preview.textContent = `${relative} — ${dayStr} night`;
}

/** Highlight the matching date chip if the date input matches an offset */
function syncDateChipSelection() {
  const dateInput = document.querySelector("#waterRotationNextDate");
  const container = document.querySelector("#waterDateChips");
  if (!dateInput || !container) return;

  container.querySelectorAll(".wm__chip").forEach((chip) => {
    const offset = parseInt(chip.dataset.dateOffset, 10);
    if (isNaN(offset)) return;
    const d = new Date();
    d.setDate(d.getDate() + offset);
    const dk = localDateKey(d);
    chip.classList.toggle("wm__chip--selected", dk === dateInput.value);
  });
}

/** Highlight the matching time chip */
function syncTimeChipSelection() {
  const timeInput = document.querySelector("#waterRotationReminderTime");
  const container = document.querySelector("#waterTimeChips");
  if (!timeInput || !container) return;

  container.querySelectorAll(".wm__chip").forEach((chip) => {
    chip.classList.toggle("wm__chip--selected", chip.dataset.time === timeInput.value);
  });
}

function closeWaterRotationModal() {
  const modal = document.querySelector("#waterRotationModal");
  if (modal) {
    modal.classList.add("hidden");
    document.body.classList.remove("modal-open");
  }
  editingWaterRotationId = null;
  // Close pickers when modal closes
  const dpDrop = document.querySelector("#datePickerDropdown");
  const tpDrop = document.querySelector("#timePickerDropdown");
  if (dpDrop) dpDrop.hidden = true;
  if (tpDrop) tpDrop.hidden = true;
}

// ── Custom Date Picker (Premium) ─────────────────────────────────────────────
let _dpViewYear = new Date().getFullYear();
let _dpViewMonth = new Date().getMonth() + 1; // 1-indexed

function setDatePickerValue(dateKey) {
  const hiddenInput = document.querySelector("#waterRotationNextDate");
  const displayText = document.querySelector("#datePickerDisplayText");
  const displaySub = document.querySelector("#datePickerDisplaySub");
  if (hiddenInput) hiddenInput.value = dateKey;

  if (displayText && dateKey) {
    const d = new Date(dateKey + "T00:00:00");
    const dayNames = ["Sunday", "Monday", "Tuesday", "Wednesday", "Thursday", "Friday", "Saturday"];
    const monthNames = ["January", "February", "March", "April", "May", "June", "July", "August", "September", "October", "November", "December"];
    displayText.textContent = `${dayNames[d.getDay()]}, ${d.getDate()} ${monthNames[d.getMonth()]}`;

    // Show relative label as subtitle
    if (displaySub) {
      displaySub.textContent = formatRelativeDate(dateKey);
    }

    // Update calendar view month to match selected date
    _dpViewYear = d.getFullYear();
    _dpViewMonth = d.getMonth() + 1;
  }

  renderDatePickerCalendar();
}

async function renderDatePickerCalendar() {
  const daysContainer = document.querySelector("#datePickerDays");
  const monthLabel = document.querySelector("#datePickerMonthLabel");
  const tamilLabel = document.querySelector("#datePickerTamilLabel");
  const weekdaysContainer = document.querySelector(".cdp__weekdays");
  if (!daysContainer) return;

  const monthNames = ["January", "February", "March", "April", "May", "June",
    "July", "August", "September", "October", "November", "December"];
  if (monthLabel) monthLabel.textContent = `${monthNames[_dpViewMonth - 1]} ${_dpViewYear}`;

  // Tamil month subtitle
  try {
    const { getTamilMonthsForGregorianMonth } = await import("./tn-calendar.js");
    const tamilInfo = getTamilMonthsForGregorianMonth(_dpViewYear, _dpViewMonth);
    if (tamilLabel && tamilInfo.label) tamilLabel.textContent = tamilInfo.label;
    else if (tamilLabel) tamilLabel.textContent = "";
  } catch { if (tamilLabel) tamilLabel.textContent = ""; }

  // Weekday headers
  if (weekdaysContainer && !weekdaysContainer.hasChildNodes()) {
    ["Su", "Mo", "Tu", "We", "Th", "Fr", "Sa"].forEach((d) => {
      const span = document.createElement("span");
      span.className = "cdp__wday";
      span.textContent = d;
      weekdaysContainer.appendChild(span);
    });
  }

  const firstDay = new Date(_dpViewYear, _dpViewMonth - 1, 1).getDay();
  const daysInMonth = new Date(_dpViewYear, _dpViewMonth, 0).getDate();
  const today = new Date();
  const todayKey = localDateKey(today);
  const selectedKey = document.querySelector("#waterRotationNextDate")?.value || "";

  // Get events for this month for dot indicators
  let eventMap = null;
  try {
    const { getEventsForMonth } = await import("./tn-calendar.js");
    const mk = `${_dpViewYear}-${String(_dpViewMonth).padStart(2, "0")}`;
    eventMap = getEventsForMonth(mk);
  } catch { /* no events available */ }

  let html = "";
  // Blanks for offset
  for (let i = 0; i < firstDay; i++) {
    html += `<span class="cdp__day cdp__day--blank"></span>`;
  }
  for (let d = 1; d <= daysInMonth; d++) {
    const dk = `${_dpViewYear}-${String(_dpViewMonth).padStart(2, "0")}-${String(d).padStart(2, "0")}`;
    let cls = "cdp__day";
    if (dk === todayKey) cls += " cdp__day--today";
    if (dk === selectedKey) cls += " cdp__day--selected";

    // Check for events on this day
    const dayEvents = eventMap?.get(dk);
    let eventDot = "";
    if (dayEvents?.length) {
      const t = dayEvents[0].type || "festival";
      cls += ` cdp__day--event cdp__day--event-${t}`;
      eventDot = `<i class="cdp__event-dot cdp__event-dot--${t}"></i>`;
    }

    html += `<span class="${cls}" data-date="${dk}"><span class="cdp__day-num">${d}</span>${eventDot}</span>`;
  }
  daysContainer.innerHTML = html;
}

function initCustomDatePicker() {
  const display = document.querySelector("#datePickerDisplay");
  const dropdown = document.querySelector("#datePickerDropdown");
  const prevBtn = document.querySelector("#datePickerPrev");
  const nextBtn = document.querySelector("#datePickerNext");
  const daysContainer = document.querySelector("#datePickerDays");
  const todayBtn = document.querySelector("#datePickerToday");
  if (!display || !dropdown) return;

  // Toggle dropdown on display tap
  display.addEventListener("click", (e) => {
    e.stopPropagation();
    // Close time picker if open
    const tpDrop = document.querySelector("#timePickerDropdown");
    if (tpDrop && !tpDrop.hidden) { tpDrop.hidden = true; document.querySelector("#timePickerDisplay")?.classList.remove("ctp__display--open"); }

    const isOpen = !dropdown.hidden;
    dropdown.hidden = isOpen;
    display.classList.toggle("cdp__display--open", !isOpen);
    if (!isOpen) renderDatePickerCalendar();
  });

  // Nav buttons with swipe animation
  if (prevBtn) {
    prevBtn.addEventListener("click", (e) => {
      e.stopPropagation();
      _dpViewMonth--;
      if (_dpViewMonth < 1) { _dpViewMonth = 12; _dpViewYear--; }
      daysContainer?.classList.add("cdp__days--slide-right");
      renderDatePickerCalendar();
      setTimeout(() => daysContainer?.classList.remove("cdp__days--slide-right"), 200);
    });
  }
  if (nextBtn) {
    nextBtn.addEventListener("click", (e) => {
      e.stopPropagation();
      _dpViewMonth++;
      if (_dpViewMonth > 12) { _dpViewMonth = 1; _dpViewYear++; }
      daysContainer?.classList.add("cdp__days--slide-left");
      renderDatePickerCalendar();
      setTimeout(() => daysContainer?.classList.remove("cdp__days--slide-left"), 200);
    });
  }

  // Today button
  if (todayBtn) {
    todayBtn.addEventListener("click", (e) => {
      e.stopPropagation();
      const dk = localDateKey();
      setDatePickerValue(dk);
      syncDateChipSelection();
      updateCyclePreview();
      updateDatePreview();
      dropdown.hidden = true;
      display.classList.remove("cdp__display--open");
    });
  }

  // Day click
  if (daysContainer) {
    daysContainer.addEventListener("click", (e) => {
      const dayEl = e.target.closest(".cdp__day:not(.cdp__day--blank)");
      if (!dayEl) return;
      const dk = dayEl.dataset.date;
      if (!dk) return;

      // Add click animation
      dayEl.classList.add("cdp__day--pop");
      setTimeout(() => dayEl.classList.remove("cdp__day--pop"), 200);

      setDatePickerValue(dk);
      syncDateChipSelection();
      updateCyclePreview();
      updateDatePreview();

      // Close dropdown with delay for animation
      setTimeout(() => {
        dropdown.hidden = true;
        display.classList.remove("cdp__display--open");
      }, 150);
    });
  }

  // Close dropdown when clicking outside
  document.addEventListener("click", (e) => {
    if (!dropdown.hidden && !e.target.closest("#customDatePicker")) {
      dropdown.hidden = true;
      display.classList.remove("cdp__display--open");
    }
  });
}

// ── Custom Time Picker (Premium Drum-Roller) ────────────────────────────────
function formatTime12(h24, m) {
  const h12 = h24 % 12 || 12;
  const ampm = h24 < 12 ? "AM" : "PM";
  return `${h12}:${String(m).padStart(2, "0")} ${ampm}`;
}

function setTimePickerValue(time24) {
  const hiddenInput = document.querySelector("#waterRotationReminderTime");
  const displayText = document.querySelector("#timePickerDisplayText");
  if (hiddenInput) hiddenInput.value = time24;

  if (displayText && time24) {
    const [h, m] = time24.split(":").map(Number);
    displayText.textContent = formatTime12(h, m);
  }

  // Sync wheel positions if dropdown is open
  syncTimeWheels(time24);
}

function syncTimeWheels(time24) {
  if (!time24) return;
  const [h24, m] = time24.split(":").map(Number);
  const h12 = h24 % 12 || 12;
  const ampm = h24 < 12 ? "AM" : "PM";

  const hourCol = document.querySelector("#timePickerHours");
  const minCol = document.querySelector("#timePickerMinutes");
  const ampmCol = document.querySelector("#timePickerAmPm");

  [
    [hourCol, h12],
    [minCol, m],
    [ampmCol, ampm],
  ].forEach(([col, val]) => {
    if (!col) return;
    col.querySelectorAll(".ctp__drum-item").forEach((el) => {
      const isActive = typeof val === "string" ? el.dataset.value === val : Number(el.dataset.value) === val;
      el.classList.toggle("ctp__drum-item--active", isActive);
    });
    const active = col.querySelector(".ctp__drum-item--active");
    if (active) setTimeout(() => active.scrollIntoView({ block: "center", behavior: "smooth" }), 30);
  });
}

function getTimeFromWheels() {
  const hourCol = document.querySelector("#timePickerHours");
  const minCol = document.querySelector("#timePickerMinutes");
  const ampmCol = document.querySelector("#timePickerAmPm");

  const h12 = Number(hourCol?.querySelector(".ctp__drum-item--active")?.dataset.value || 12);
  const m = Number(minCol?.querySelector(".ctp__drum-item--active")?.dataset.value || 0);
  const ampm = ampmCol?.querySelector(".ctp__drum-item--active")?.dataset.value || "PM";

  let h24 = h12;
  if (ampm === "AM" && h12 === 12) h24 = 0;
  else if (ampm === "PM" && h12 !== 12) h24 = h12 + 12;

  return `${String(h24).padStart(2, "0")}:${String(m).padStart(2, "0")}`;
}

function initCustomTimePicker() {
  const display = document.querySelector("#timePickerDisplay");
  const dropdown = document.querySelector("#timePickerDropdown");
  const hourCol = document.querySelector("#timePickerHours");
  const minCol = document.querySelector("#timePickerMinutes");
  const ampmCol = document.querySelector("#timePickerAmPm");
  const doneBtn = document.querySelector("#timePickerDone");
  if (!display || !dropdown) return;

  // Build hour items (1–12)
  if (hourCol && !hourCol.hasChildNodes()) {
    for (let h = 1; h <= 12; h++) {
      const el = document.createElement("div");
      el.className = "ctp__drum-item";
      el.dataset.value = h;
      el.textContent = String(h).padStart(2, "0");
      hourCol.appendChild(el);
    }
  }

  // Build minute items (00, 05, 10…55)
  if (minCol && !minCol.hasChildNodes()) {
    for (let m = 0; m < 60; m += 5) {
      const el = document.createElement("div");
      el.className = "ctp__drum-item";
      el.dataset.value = m;
      el.textContent = String(m).padStart(2, "0");
      minCol.appendChild(el);
    }
  }

  // Build AM/PM items
  if (ampmCol && !ampmCol.hasChildNodes()) {
    ["AM", "PM"].forEach((v) => {
      const el = document.createElement("div");
      el.className = "ctp__drum-item";
      el.dataset.value = v;
      el.textContent = v;
      ampmCol.appendChild(el);
    });
  }

  // Toggle dropdown
  display.addEventListener("click", (e) => {
    e.stopPropagation();
    // Close date picker if open
    const dpDrop = document.querySelector("#datePickerDropdown");
    if (dpDrop && !dpDrop.hidden) { dpDrop.hidden = true; document.querySelector("#datePickerDisplay")?.classList.remove("cdp__display--open"); }

    const isOpen = !dropdown.hidden;
    dropdown.hidden = isOpen;
    display.classList.toggle("ctp__display--open", !isOpen);
    if (!isOpen) {
      const current = document.querySelector("#waterRotationReminderTime")?.value || "17:30";
      syncTimeWheels(current);
    }
  });

  // Handle item clicks on all columns
  [hourCol, minCol, ampmCol].forEach((col) => {
    if (!col) return;
    col.addEventListener("click", (e) => {
      const item = e.target.closest(".ctp__drum-item");
      if (!item) return;
      col.querySelectorAll(".ctp__drum-item").forEach((el) => el.classList.remove("ctp__drum-item--active"));
      item.classList.add("ctp__drum-item--active");
      item.scrollIntoView({ block: "center", behavior: "smooth" });

      // Live-update the display text
      const time24 = getTimeFromWheels();
      const displayText = document.querySelector("#timePickerDisplayText");
      const [h, m] = time24.split(":").map(Number);
      if (displayText) displayText.textContent = formatTime12(h, m);
    });
  });

  // Scroll-snap: pick the closest item after scroll ends
  [hourCol, minCol].forEach((col) => {
    if (!col) return;
    let scrollTimer;
    col.addEventListener("scroll", () => {
      clearTimeout(scrollTimer);
      scrollTimer = setTimeout(() => {
        const items = col.querySelectorAll(".ctp__drum-item");
        const colRect = col.getBoundingClientRect();
        const centerY = colRect.top + colRect.height / 2;
        let closest = null;
        let minDist = Infinity;
        items.forEach((item) => {
          const r = item.getBoundingClientRect();
          const dist = Math.abs(r.top + r.height / 2 - centerY);
          if (dist < minDist) { minDist = dist; closest = item; }
        });
        if (closest) {
          col.querySelectorAll(".ctp__drum-item").forEach((el) => el.classList.remove("ctp__drum-item--active"));
          closest.classList.add("ctp__drum-item--active");
          closest.scrollIntoView({ block: "center", behavior: "smooth" });

          // Update display
          const time24 = getTimeFromWheels();
          const displayText = document.querySelector("#timePickerDisplayText");
          const [h, m] = time24.split(":").map(Number);
          if (displayText) displayText.textContent = formatTime12(h, m);
        }
      }, 80);
    });
  });

  // Done button
  if (doneBtn) {
    doneBtn.addEventListener("click", (e) => {
      e.stopPropagation();
      const time24 = getTimeFromWheels();
      setTimePickerValue(time24);
      syncTimeChipSelection();
      dropdown.hidden = true;
      display.classList.remove("ctp__display--open");
    });
  }

  // Close dropdown when clicking outside
  document.addEventListener("click", (e) => {
    if (!dropdown.hidden && !e.target.closest("#customTimePicker")) {
      const time24 = getTimeFromWheels();
      setTimePickerValue(time24);
      syncTimeChipSelection();
      dropdown.hidden = true;
      display.classList.remove("ctp__display--open");
    }
  });
}

// ── Special Day Banner + Birthday Wish ────────────────────────────────────────
async function renderSpecialDayBanner() {
  const banner = document.querySelector("#specialDayBanner");
  if (!banner) return;

  try {
    const { getEventsForDate, getDayInfo } = await import("./tn-calendar.js");
    const todayKey = localDateKey();
    const events = getEventsForDate(todayKey);
    const dayInfo = getDayInfo(todayKey);

    // Also check next 3 days for upcoming events
    const upcomingChips = [];
    for (let offset = 1; offset <= 3; offset++) {
      const d = new Date();
      d.setDate(d.getDate() + offset);
      const dk = localDateKey(d);
      const upEvents = getEventsForDate(dk);
      if (upEvents.length) {
        const label = offset === 1 ? "Tomorrow" : offset === 2 ? "In 2 days" : "In 3 days";
        for (const e of upEvents) {
          upcomingChips.push({ ...e, _upcoming: label });
        }
      }
    }

    if (!events.length && !dayInfo.moon?.isSpecial && !upcomingChips.length) {
      banner.hidden = true;
      return;
    }

    let html = "";

    // Check if it's the user's birthday (matches any "Birthday" event with the user's name or "My Birthday")
    const isBirthday = events.some((e) => {
      const name = (e.name || "").toLowerCase();
      return name.includes("birthday") && (name.includes("vijay") || name.includes("my birthday") || e.nameTA === "விஜய் பிறந்தநாள்");
    });

    // Build event chips
    const chips = events.map((e) => {
      const typeColors = {
        birthday: { bg: "rgba(236, 72, 153, 0.12)", border: "rgba(236, 72, 153, 0.3)", color: "#ec4899", icon: "🎂" },
        anniversary: { bg: "rgba(225, 29, 72, 0.12)", border: "rgba(225, 29, 72, 0.3)", color: "#e11d48", icon: "💞" },
        festival: { bg: "rgba(245, 158, 11, 0.12)", border: "rgba(245, 158, 11, 0.3)", color: "#f59e0b", icon: "🎉" },
        national: { bg: "rgba(59, 130, 246, 0.12)", border: "rgba(59, 130, 246, 0.3)", color: "#3b82f6", icon: "🇮🇳" },
        government: { bg: "rgba(16, 185, 129, 0.12)", border: "rgba(16, 185, 129, 0.3)", color: "#10b981", icon: "📋" },
        regional: { bg: "rgba(139, 92, 246, 0.12)", border: "rgba(139, 92, 246, 0.3)", color: "#8b5cf6", icon: "🏛️" },
      };
      const c = typeColors[e.type] || typeColors.festival;
      return `<div class="sdb__chip" style="background:${c.bg};border:1px solid ${c.border};color:${c.color}">
        <span class="sdb__chip-icon">${e.emoji || c.icon}</span>
        <span class="sdb__chip-text">${e.nameTA || e.name}</span>
      </div>`;
    });

    // Moon phase info
    if (dayInfo.moon?.isSpecial) {
      const moonColor = dayInfo.moon.phase === "new" ? "#a78bfa" : "#fbbf24";
      chips.push(`<div class="sdb__chip" style="background:rgba(167,139,250,0.1);border:1px solid rgba(167,139,250,0.2);color:${moonColor}">
        <span class="sdb__chip-icon">${dayInfo.moon.emoji}</span>
        <span class="sdb__chip-text">${dayInfo.moon.nameTA}</span>
      </div>`);
    }

    // Add upcoming event chips (dimmer styling)
    for (const ue of upcomingChips) {
      chips.push(`<div class="sdb__chip sdb__chip--upcoming" style="background:rgba(148,163,184,0.06);border:1px solid rgba(148,163,184,0.15);color:var(--text-secondary,#94a3b8)">
        <span class="sdb__chip-icon">${ue.emoji || "📅"}</span>
        <span class="sdb__chip-text">${ue.nameTA || ue.name} <small>(${ue._upcoming})</small></span>
      </div>`);
    }

    const todayLabel = events.length || dayInfo.moon?.isSpecial ? "✨ Today's Special" : "📅 Coming Up";

    html = `<div class="sdb__inner">
      <div class="sdb__label">${todayLabel}</div>
      <div class="sdb__chips">${chips.join("")}</div>
    </div>`;

    banner.innerHTML = html;
    banner.hidden = false;

    // Show birthday wish if it's the user's birthday
    if (isBirthday) showBirthdayWish();
  } catch {
    banner.hidden = true;
  }
}

function showBirthdayWish() {
  // Only show once per day
  const todayKey = localDateKey();
  const shownKey = `birthdayWish_${todayKey}`;
  if (localStorage.getItem(shownKey)) return;

  const overlay = document.querySelector("#birthdayWishOverlay");
  const msgEl = document.querySelector("#birthdayWishMessage");
  const closeBtn = document.querySelector("#birthdayWishClose");
  const confettiEl = document.querySelector("#birthdayConfetti");
  if (!overlay) return;

  // Set message
  if (msgEl) {
    const messages = [
      `Wishing you the most wonderful birthday! 🌟\nMay this year bring you joy, success & prosperity!`,
      `Another year of amazing achievements awaits! 💫\nHave a fantastic birthday!`,
      `May your birthday be as special as you are! 🎊\nCheers to a year of happiness & growth!`,
    ];
    msgEl.textContent = messages[Math.floor(Math.random() * messages.length)];
  }

  // Generate confetti particles
  if (confettiEl) {
    const confettiColors = ["#f59e0b", "#ec4899", "#3b82f6", "#10b981", "#8b5cf6", "#ef4444", "#06b6d4", "#00a884"];
    const shapes = ["●", "■", "▲", "★", "♦", "🎈", "🎉", "✨"];
    let confettiHtml = "";
    for (let i = 0; i < 40; i++) {
      const color = confettiColors[Math.floor(Math.random() * confettiColors.length)];
      const shape = shapes[Math.floor(Math.random() * shapes.length)];
      const left = Math.random() * 100;
      const delay = Math.random() * 3;
      const duration = 2 + Math.random() * 3;
      const size = 0.6 + Math.random() * 0.8;
      confettiHtml += `<span class="birthday-confetti-piece" style="left:${left}%;animation-delay:${delay}s;animation-duration:${duration}s;font-size:${size}rem;color:${color}">${shape}</span>`;
    }
    confettiEl.innerHTML = confettiHtml;
  }

  overlay.hidden = false;
  overlay.classList.add("birthday-wish--animate");
  document.body.classList.add("modal-open");

  // Haptic
  haptic("success");

  // Close handler
  const close = () => {
    overlay.classList.add("birthday-wish--exit");
    localStorage.setItem(shownKey, "1");
    setTimeout(() => {
      overlay.hidden = true;
      overlay.classList.remove("birthday-wish--animate", "birthday-wish--exit");
      document.body.classList.remove("modal-open");
    }, 400);
  };

  closeBtn?.addEventListener("click", close, { once: true });
  overlay.addEventListener("click", (e) => {
    if (e.target === overlay) close();
  }, { once: true });
}

async function saveWaterRotation() {
  const nameInput = document.querySelector("#waterRotationName");
  const cycleInput = document.querySelector("#waterRotationCycleDays");
  const dateInput = document.querySelector("#waterRotationNextDate");
  const timeInput = document.querySelector("#waterRotationReminderTime");
  const msgEl = document.querySelector("#waterRotationModalMessage");
  const saveBtn = document.querySelector("#saveWaterRotationBtn");

  const name = nameInput?.value.trim();
  if (!name) {
    showMessage(msgEl, "Please enter a name.", true);
    nameInput?.focus();
    return;
  }

  const cycleDays = parseInt(cycleInput?.value, 10);
  if (!cycleDays || cycleDays < 1 || cycleDays > 30) {
    showMessage(msgEl, "Cycle days must be between 1 and 30.", true);
    cycleInput?.focus();
    return;
  }

  const nextDate = dateInput?.value;
  if (!nextDate) {
    showMessage(msgEl, "Please select the next turn date.", true);
    dateInput?.focus();
    return;
  }

  if (saveBtn) saveBtn.disabled = true;
  try {
    const reminderTime = timeInput?.value || "17:30";
    const now = new Date().toISOString();

    if (editingWaterRotationId) {
      // Update existing
      const existing = await getWaterRotation(editingWaterRotationId);
      if (!existing) return;
      existing.name = name;
      existing.cycleDays = cycleDays;
      existing.nextDate = nextDate;
      existing.reminderTime = reminderTime;
      existing.updatedAt = now;
      await putWaterRotation(existing);
      logAudit("waterRotation", existing.id, "update", null, existing);
      showToast("Water turn updated ✓", "success");
    } else {
      // Create new
      const rotation = {
        id: crypto.randomUUID(),
        name,
        cycleDays,
        nextDate,
        reminderTime,
        status: "scheduled",
        postponeReason: "",
        active: true,
        deleted: false,
        history: [],
        createdAt: now,
        updatedAt: now,
      };
      await putWaterRotation(rotation);
      logAudit("waterRotation", rotation.id, "create", null, rotation);
      showToast("Water turn added ✓", "success");
    }

    closeWaterRotationModal();
    haptic("success");
    await refreshUI();

    // Sync updated schedule to push worker (fire-and-forget)
    getActiveWaterRotations().then((rots) => syncScheduleToWorker(rots)).catch(() => {});

    // Auto-open the section
    const section = document.querySelector("#waterRotationSection");
    if (section && !section.open) section.open = true;
  } catch (err) {
    showToast("Failed to save water turn. Please try again.", "error");
    reportError(err);
  } finally {
    if (saveBtn) saveBtn.disabled = false;
  }
}

// ── Water Rotation: Complete ──────────────────────────────────────────────
async function completeWaterRotation(id) {
  try {
    const rot = await getWaterRotation(id);
    if (!rot) return;

    const oldDate = rot.nextDate;
    const historyEntry = {
      date: oldDate,
      status: "completed",
      completedAt: new Date().toISOString(),
    };

    rot.history = rot.history || [];
    rot.history.unshift(historyEntry);
    rot.nextDate = calculateNextDate(oldDate, rot.cycleDays);
    rot.status = "scheduled";
    rot.postponeReason = "";
    rot.updatedAt = new Date().toISOString();

    await putWaterRotation(rot);
    logAudit("waterRotation", rot.id, "complete", { oldDate }, rot);

    haptic("success");
    showSuccessAnimation();
    showToast(`✅ Done! Next turn: ${formatRelativeDate(rot.nextDate)}`, "success");
    await refreshUI();

    // Sync updated schedule to push worker — await to ensure cron uses new nextDate
    try {
      const rots = await getActiveWaterRotations();
      await syncScheduleToWorker(rots);
    } catch (syncErr) {
      console.warn("[Complete] Worker sync failed:", syncErr.message);
      showToast("⚠️ Cloud sync failed. SMS reminder may not update.", "error", 8000, {
        onRetry: async () => {
          const r = await getActiveWaterRotations();
          await syncScheduleToWorker(r);
        },
        retryLabel: "Sync Now",
      });
    }
  } catch (err) {
    showToast("Failed to complete water turn. Please try again.", "error");
  }
}

// ── Water Rotation: Postpone ──────────────────────────────────────────────
function openPostponeSheet(id) {
  const sheet = document.querySelector("#waterPostponeSheet");
  if (!sheet) return;

  postponingWaterRotationId = id;
  const rot = cachedWaterRotations.find((r) => r.id === id);
  if (!rot) return;

  const info = document.querySelector("#postponeCurrentInfo");
  if (info) {
    info.textContent = `${rot.name} — currently scheduled for ${formatRelativeDate(rot.nextDate)} (${rot.nextDate})`;
  }

  // Set tomorrow as default new date, with min=today to prevent past dates
  const tomorrow = new Date();
  tomorrow.setDate(tomorrow.getDate() + 1);
  const tomorrowKey = localDateKey(tomorrow);
  const newDateInput = document.querySelector("#postponeNewDate");
  if (newDateInput) {
    newDateInput.value = tomorrowKey;
    newDateInput.min = localDateKey(); // prevent past date selection
  }

  const reasonSelect = document.querySelector("#postponeReason");
  if (reasonSelect) reasonSelect.value = "Shutdown";

  const customField = document.querySelector("#postponeCustomReasonField");
  if (customField) customField.style.display = "none";

  const errorEl = document.querySelector("#postponeNewDateError");
  if (errorEl) errorEl.textContent = "";

  sheet.classList.remove("hidden");
  document.body.classList.add("modal-open");
  requestAnimationFrame(() => sheet.classList.add("open"));
}

function closePostponeSheet() {
  const sheet = document.querySelector("#waterPostponeSheet");
  if (!sheet) return;
  sheet.classList.remove("open");
  document.body.classList.remove("modal-open");
  setTimeout(() => sheet.classList.add("hidden"), 300);
  postponingWaterRotationId = null;
}

async function savePostpone() {
  if (!postponingWaterRotationId) return;

  const newDateInput = document.querySelector("#postponeNewDate");
  const reasonSelect = document.querySelector("#postponeReason");
  const customReasonInput = document.querySelector("#postponeCustomReason");
  const errorEl = document.querySelector("#postponeNewDateError");

  const newDate = newDateInput?.value;
  if (!newDate) {
    if (errorEl) errorEl.textContent = "Please select a new date.";
    return;
  }

  // Prevent selecting a past date
  const today = localDateKey();
  if (newDate < today) {
    if (errorEl) errorEl.textContent = "Date cannot be in the past.";
    return;
  }

  let reason = reasonSelect?.value || "Other";
  if (reason === "Other" && customReasonInput?.value.trim()) {
    reason = customReasonInput.value.trim();
  }

  try {
    const rot = await getWaterRotation(postponingWaterRotationId);
    if (!rot) return;

    const oldDate = rot.nextDate;
    const historyEntry = {
      date: oldDate,
      status: "postponed",
      reason,
      newDate,
      postponedAt: new Date().toISOString(),
    };

    rot.history = rot.history || [];
    rot.history.unshift(historyEntry);
    rot.nextDate = newDate;
    rot.status = "postponed";
    rot.postponeReason = reason;
    rot.updatedAt = new Date().toISOString();

    await putWaterRotation(rot);
    logAudit("waterRotation", rot.id, "postpone", { oldDate, reason }, rot);

    closePostponeSheet();
    haptic("success");
    showToast(`⏭️ Postponed to ${formatRelativeDate(newDate)}`, "warning");
    await refreshUI();

    // Sync updated schedule to push worker — MUST succeed to prevent
    // the cron from sending SMS for the old date.
    // Await the sync and warn if it fails (not fire-and-forget).
    try {
      const rots = await getActiveWaterRotations();
      await syncScheduleToWorker(rots);
    } catch (syncErr) {
      console.warn("[Postpone] Worker sync failed:", syncErr.message);
      showToast("⚠️ Postpone saved but cloud sync failed. SMS may fire for old date.", "error", 0, {
        onRetry: async () => {
          const r = await getActiveWaterRotations();
          await syncScheduleToWorker(r);
        },
        retryLabel: "Sync Now",
      });
    }
  } catch (err) {
    showToast("Failed to save postponement. Please try again.", "error");
  }
}

// ── Water Rotation: History ───────────────────────────────────────────────
function openWaterHistory(id) {
  const sheet = document.querySelector("#waterHistorySheet");
  if (!sheet) return;

  const rot = cachedWaterRotations.find((r) => r.id === id);
  if (!rot) return;

  const title = document.querySelector("#waterHistoryTitle");
  if (title) title.textContent = `📜 ${rot.name} — History`;

  const list = document.querySelector("#waterHistoryList");
  if (!list) return;

  const history = rot.history || [];
  if (!history.length) {
    list.innerHTML = '<p class="empty-state" style="padding: 20px; text-align: center;">No history yet.</p>';
  } else {
    list.innerHTML = history.map((entry) => {
      const isCompleted = entry.status === "completed";
      const iconClass = isCompleted ? "water-history-item__icon--completed" : "water-history-item__icon--postponed";
      const icon = isCompleted ? "✅" : "⏭️";
      const dateObj = new Date(entry.date + "T00:00:00");
      const dateStr = dateObj.toLocaleDateString(appSettings.locale, {
        weekday: "short",
        day: "numeric",
        month: "short",
        year: "numeric",
      });

      let detail = "";
      if (isCompleted) {
        detail = "Completed";
      } else {
        detail = `Postponed: ${escapeHtml(entry.reason || "Unknown")}`;
        if (entry.newDate) {
          const newDateObj = new Date(entry.newDate + "T00:00:00");
          const newDateStr = newDateObj.toLocaleDateString(appSettings.locale, {
            weekday: "short",
            day: "numeric",
            month: "short",
          });
          detail += ` → ${escapeHtml(newDateStr)}`;
        }
      }

      return `
        <div class="water-history-item">
          <div class="water-history-item__icon ${iconClass}">${icon}</div>
          <div class="water-history-item__info">
            <div class="water-history-item__date">${escapeHtml(dateStr)}</div>
            <div class="water-history-item__detail">${detail}</div>
          </div>
        </div>
      `;
    }).join("");
  }

  sheet.classList.remove("hidden");
  document.body.classList.add("modal-open");
  requestAnimationFrame(() => sheet.classList.add("open"));
}

function closeWaterHistory() {
  const sheet = document.querySelector("#waterHistorySheet");
  if (!sheet) return;
  sheet.classList.remove("open");
  document.body.classList.remove("modal-open");
  setTimeout(() => sheet.classList.add("hidden"), 300);
}

// ── Water Rotation: Delete ────────────────────────────────────────────────
async function deleteWaterRotationById(id) {
  const rot = cachedWaterRotations.find((r) => r.id === id);
  if (!rot) return;

  const historyCount = (rot.history || []).length;
  const historyNote = historyCount > 0
    ? ` This will also remove ${historyCount} history ${historyCount === 1 ? "entry" : "entries"}.`
    : "";
  const confirmed = await showConfirm(
    "Delete Water Turn",
    `Remove "${rot.name}"?${historyNote}`
  );
  if (!confirmed) return;

  try {
    await deleteWaterRotation(id);
    logAudit("waterRotation", id, "delete", rot, null);
    showToast("Water turn deleted", "success");
    haptic("success");
    await refreshUI();

    // Sync updated schedule to push worker
    getActiveWaterRotations().then((rots) => syncScheduleToWorker(rots)).catch(() => {});
  } catch (err) {
    showToast("Failed to delete water turn. Please try again.", "error");
  }
}

// ── Water Rotation: Init Event Handlers ───────────────────────────────────
function initWaterRotations() {
  // Add button
  const addBtn = document.querySelector("#addWaterRotationBtn");
  if (addBtn) addBtn.addEventListener("click", () => openWaterRotationModal());

  // Save button in modal
  const saveBtn = document.querySelector("#saveWaterRotationBtn");
  if (saveBtn) saveBtn.addEventListener("click", saveWaterRotation);

  // Close modal buttons
  document.querySelectorAll('[data-modal="waterRotationModal"]').forEach((btn) => {
    btn.addEventListener("click", closeWaterRotationModal);
  });

  // Pattern chip selection
  const chipContainer = document.querySelector("#waterPatternChips");
  if (chipContainer) {
    chipContainer.addEventListener("click", (e) => {
      const chip = e.target.closest(".wm__pat");
      if (!chip) return;

      // Highlight selected chip
      chipContainer.querySelectorAll(".wm__pat").forEach((c) =>
        c.classList.remove("wm__pat--selected")
      );
      chip.classList.add("wm__pat--selected");

      const cycle = chip.dataset.cycle;
      const nameInput = document.querySelector("#waterRotationName");
      const cycleInput = document.querySelector("#waterRotationCycleDays");
      const cycleDaysField = document.querySelector("#waterCycleDaysField");

      if (cycle === "custom") {
        // Show cycle input, focus it
        if (cycleDaysField) cycleDaysField.style.display = "";
        cycleInput?.focus();
      } else {
        const days = parseInt(cycle, 10);
        if (cycleInput) cycleInput.value = days;
        // Auto-fill name if empty
        const presetName = chip.dataset.name;
        if (nameInput && !nameInput.value.trim() && presetName) {
          nameInput.value = presetName;
        }
        if (cycleDaysField) cycleDaysField.style.display = "";
      }
      updateCyclePreview();
    });
  }

  // Live preview when cycle days or date changes
  const cycleInput = document.querySelector("#waterRotationCycleDays");
  const dateInput = document.querySelector("#waterRotationNextDate");
  if (cycleInput) cycleInput.addEventListener("input", () => { updateCyclePreview(); updateDatePreview(); });
  if (dateInput) dateInput.addEventListener("change", () => { updateCyclePreview(); updateDatePreview(); syncDateChipSelection(); });

  // Date quick-select chips
  const dateChipContainer = document.querySelector("#waterDateChips");
  if (dateChipContainer) {
    dateChipContainer.addEventListener("click", (e) => {
      const chip = e.target.closest(".wm__chip");
      if (!chip) return;
      const offset = parseInt(chip.dataset.dateOffset, 10);
      if (isNaN(offset)) return;

      const d = new Date();
      d.setDate(d.getDate() + offset);
      const dk = localDateKey(d);

      setDatePickerValue(dk);

      // Highlight selected chip
      dateChipContainer.querySelectorAll(".wm__chip").forEach((c) =>
        c.classList.remove("wm__chip--selected")
      );
      chip.classList.add("wm__chip--selected");

      updateCyclePreview();
      updateDatePreview();
    });
  }

  // Time quick-select chips
  const timeChipContainer = document.querySelector("#waterTimeChips");
  if (timeChipContainer) {
    timeChipContainer.addEventListener("click", (e) => {
      const chip = e.target.closest(".wm__chip");
      if (!chip) return;
      const time = chip.dataset.time;
      if (!time) return;

      setTimePickerValue(time);

      // Highlight selected chip
      timeChipContainer.querySelectorAll(".wm__chip").forEach((c) =>
        c.classList.remove("wm__chip--selected")
      );
      chip.classList.add("wm__chip--selected");
    });
  }

  // Initialize custom pickers
  initCustomDatePicker();
  initCustomTimePicker();

  // Postpone sheet
  document.querySelectorAll('[data-action="close-postpone-sheet"]').forEach((btn) => {
    btn.addEventListener("click", closePostponeSheet);
  });
  const savePostponeBtn = document.querySelector("#savePostponeBtn");
  if (savePostponeBtn) savePostponeBtn.addEventListener("click", savePostpone);

  // Postpone reason toggle for custom input
  const reasonSelect = document.querySelector("#postponeReason");
  if (reasonSelect) {
    reasonSelect.addEventListener("change", () => {
      const customField = document.querySelector("#postponeCustomReasonField");
      if (customField) customField.style.display = reasonSelect.value === "Other" ? "" : "none";
    });
  }

  // Water history sheet close
  document.querySelectorAll('[data-action="close-water-history"]').forEach((btn) => {
    btn.addEventListener("click", closeWaterHistory);
  });

  // Delegated click handler for water rotation cards
  const listEl = document.querySelector("#waterRotationList");
  if (listEl) {
    listEl.addEventListener("click", async (e) => {
      const btn = e.target.closest("[data-action]");
      if (!btn) return;

      const action = btn.dataset.action;
      const id = btn.dataset.waterId;

      switch (action) {
        case "complete-water":
          await completeWaterRotation(id);
          break;
        case "postpone-water":
          openPostponeSheet(id);
          break;
        case "water-history":
          openWaterHistory(id);
          break;
        case "edit-water":
          openWaterRotationModal(id);
          break;
        case "delete-water":
          await deleteWaterRotationById(id);
          break;
        case "enable-water-notif": {
          try {
            console.log("[Notif] 1️⃣ Requesting notification permission...");
            const perm = await requestNotificationPermission();
            console.log("[Notif] 2️⃣ Permission result:", perm);

            if (perm === "granted") {
              showToast("🔔 Notification permission granted!", "success");

              // Re-register background sync now that we have permission
              await registerBackgroundReminders();
              console.log("[Notif] 3️⃣ Background reminders registered");

              // Subscribe to Web Push for REAL background notifications
              // (works even when app hasn't been opened for days!)
              const pushOk = isPushSupported();
              console.log("[Notif] 4️⃣ Push supported:", pushOk);

              if (pushOk) {
                const rotations = await getActiveWaterRotations();
                console.log("[Notif] 5️⃣ Subscribing to push with", rotations.length, "rotations...");
                const pushResult = await subscribeToPush(rotations);
                console.log("[Notif] 6️⃣ Push result:", pushResult);

                if (pushResult.success) {
                  _pushSubscribedCache = true;
                  showToast("🚀 Push notifications enabled! App close pannaalum reminder varum", "success");
                } else {
                  showToast(`⚠️ Push subscribe failed: ${pushResult.error}`, "warning");
                  console.warn("[Push] Subscribe failed:", pushResult.error);
                }
              } else {
                console.log("[Notif] Push not supported — VAPID:", !!pushConfig?.vapidPublicKey, "URL:", !!pushConfig?.workerUrl);
                showToast("🔔 Local notifications enabled (push not configured)", "success");
              }

              showNotificationSetupGuide();
            } else if (perm === "denied") {
              showToast("❌ Notification permission denied. Browser settings la allow pannunga.", "error");
            } else {
              showToast("⚠️ Notification permission: " + perm, "warning");
            }
          } catch (err) {
            console.error("[Notif] Error:", err);
            showToast("❌ Error: " + err.message, "error");
          }
          await refreshUI();
          break;
        }
      }
    });
  }

  // Calendar view
  initWaterCalendar();

  // Start reminder loop
  stopReminderLoop = startReminderLoop(
    () => getActiveWaterRotations(),
    (triggered) => {
      // Show in-app toast when notifications fire
      for (const rot of triggered) {
        showToast(`🚰 ${rot.name} — Innikku thanneer murai!`, "info");
      }
    }
  );

  // Reset shown notifications at midnight (both in-app and service worker)
  const now = new Date();
  const msUntilMidnight =
    new Date(now.getFullYear(), now.getMonth(), now.getDate() + 1).getTime() -
    now.getTime();
  setTimeout(() => {
    resetShownNotifications();
    // Also clear the SW's shown-notifications cache
    if (navigator.serviceWorker?.controller) {
      navigator.serviceWorker.controller.postMessage({ type: "RESET_SHOWN_NOTIFICATIONS" });
    }
    // Then reset every 24 hours
    setInterval(() => {
      resetShownNotifications();
      if (navigator.serviceWorker?.controller) {
        navigator.serviceWorker.controller.postMessage({ type: "RESET_SHOWN_NOTIFICATIONS" });
      }
    }, 24 * 60 * 60 * 1000);
  }, msUntilMidnight);
}

// ── Water Rotation: Calendar View ─────────────────────────────────────────
const ROTATION_COLORS = ["#3b82f6", "#f59e0b", "#10b981", "#ec4899", "#8b5cf6"];
let waterCalMonth = null; // "YYYY-MM"
let waterCalSelectedDate = null;

function openWaterCalendar() {
  const sheet = document.querySelector("#waterCalendarSheet");
  if (!sheet) return;

  waterCalMonth = currentMonthKey();
  waterCalSelectedDate = localDateKey();

  renderWaterCalendar();
  sheet.classList.remove("hidden");
  document.body.classList.add("modal-open");
  requestAnimationFrame(() => sheet.classList.add("open"));
}

function closeWaterCalendar() {
  const sheet = document.querySelector("#waterCalendarSheet");
  if (!sheet) return;
  sheet.classList.remove("open");
  document.body.classList.remove("modal-open");
  setTimeout(() => sheet.classList.add("hidden"), 300);
}

/**
 * Project all future turn dates for each rotation within a date range.
 * Also includes past completed/postponed dates from history.
 */
function projectRotationDates(rotations, startDate, endDate) {
  /** Map<dateKey, Array<{ rotation, colorIdx, status }>> */
  const dateMap = new Map();

  const addEntry = (dk, rotation, colorIdx, status) => {
    if (dk < startDate || dk > endDate) return;
    if (!dateMap.has(dk)) dateMap.set(dk, []);
    dateMap.get(dk).push({ rotation, colorIdx, status });
  };

  for (let ri = 0; ri < rotations.length; ri++) {
    const rot = rotations[ri];
    if (!rot.active || rot.deleted) continue;
    const colorIdx = ri % ROTATION_COLORS.length;

    // Project forward from nextDate
    let d = rot.nextDate;
    // Also project backward from nextDate to start of range
    // (go back enough cycles to cover the range)
    const maxBackCycles = Math.ceil(60 / (rot.cycleDays || 7));
    let backDate = rot.nextDate;
    for (let i = 0; i < maxBackCycles; i++) {
      const prev = calculateNextDate(backDate, -(rot.cycleDays || 7));
      if (prev < startDate) break;
      backDate = prev;
    }

    // Forward from earliest projected date
    let current = backDate;
    let safety = 0;
    while (current <= endDate && safety < 200) {
      addEntry(current, rot, colorIdx, current < localDateKey() ? "past" : current === localDateKey() ? "today" : "upcoming");
      current = calculateNextDate(current, rot.cycleDays || 7);
      safety++;
    }

    // History entries (completed / postponed)
    for (const entry of (rot.history || [])) {
      if (entry.date >= startDate && entry.date <= endDate) {
        // Override status with actual history status
        const existing = dateMap.get(entry.date);
        if (existing) {
          const match = existing.find((e) => e.rotation.id === rot.id);
          if (match) {
            match.status = entry.status; // "completed" or "postponed"
            continue;
          }
        }
        addEntry(entry.date, rot, colorIdx, entry.status);
      }
    }
  }

  return dateMap;
}

function renderWaterCalendar() {
  const grid = document.querySelector("#waterCalGrid");
  const label = document.querySelector("#waterCalMonthLabel");
  const legend = document.querySelector("#waterCalLegend");
  const detail = document.querySelector("#waterCalDayDetail");
  if (!grid || !label) return;

  const [year, month] = waterCalMonth.split("-").map(Number);
  const monthDate = new Date(year, month - 1, 1);
  const monthName = monthDate.toLocaleDateString(appSettings.locale, { month: "long", year: "numeric" });
  label.textContent = monthName;

  const daysInMonth = new Date(year, month, 0).getDate();
  const firstDayOfWeek = new Date(year, month - 1, 1).getDay(); // 0=Sun
  const today = localDateKey();

  // Date range for this month
  const startDate = `${waterCalMonth}-01`;
  const endDate = `${waterCalMonth}-${String(daysInMonth).padStart(2, "0")}`;

  // Get active rotations
  const rotations = cachedWaterRotations.filter((r) => r.active && !r.deleted);
  const dateMap = projectRotationDates(rotations, startDate, endDate);

  // Day headers
  const dayNames = ["Sun", "Mon", "Tue", "Wed", "Thu", "Fri", "Sat"];
  let html = dayNames.map((d) => `<div class="water-cal__day-header">${d}</div>`).join("");

  // Empty cells before first day
  for (let i = 0; i < firstDayOfWeek; i++) {
    html += '<div class="water-cal__cell water-cal__cell--empty"></div>';
  }

  // Day cells
  for (let day = 1; day <= daysInMonth; day++) {
    const dk = `${waterCalMonth}-${String(day).padStart(2, "0")}`;
    const isToday = dk === today;
    const isPast = dk < today;
    const isSelected = dk === waterCalSelectedDate;
    const entries = dateMap.get(dk) || [];

    let cellClass = "water-cal__cell";
    if (isToday) cellClass += " water-cal__cell--today";
    if (isPast && !isToday) cellClass += " water-cal__cell--past";
    if (isSelected) cellClass += " water-cal__cell--selected";

    const dots = entries.map((e) => {
      let dotClass = `water-cal__dot water-cal__dot--${e.colorIdx}`;
      if (e.status === "completed") dotClass += " water-cal__dot--completed";
      return `<span class="${dotClass}"></span>`;
    }).join("");

    html += `
      <div class="${cellClass}" data-cal-date="${dk}">
        <span class="water-cal__day-num">${day}</span>
        <div class="water-cal__dots">${dots}</div>
      </div>`;
  }

  grid.innerHTML = html;

  // Legend
  if (legend) {
    legend.innerHTML = rotations.map((rot, i) => {
      const colorIdx = i % ROTATION_COLORS.length;
      return `
        <div class="water-cal__legend-item">
          <span class="water-cal__legend-dot" style="background:${ROTATION_COLORS[colorIdx]}"></span>
          ${escapeHtml(rot.name)}
        </div>`;
    }).join("") + `
      <div class="water-cal__legend-item">
        <span class="water-cal__legend-dot" style="background:transparent; border: 1.5px solid #94a3b8;"></span>
        Completed
      </div>`;
  }

  // Render detail for selected date
  renderCalendarDayDetail(dateMap, rotations);

  // Store dateMap & rotations on grid for delegated handler
  grid._waterCalData = { dateMap, rotations };
}

function renderCalendarDayDetail(dateMap, rotations) {
  const detail = document.querySelector("#waterCalDayDetail");
  if (!detail || !waterCalSelectedDate) return;

  const entries = dateMap.get(waterCalSelectedDate) || [];
  const dateObj = new Date(waterCalSelectedDate + "T00:00:00");
  const dateStr = dateObj.toLocaleDateString(appSettings.locale, {
    weekday: "long",
    day: "numeric",
    month: "long",
    year: "numeric",
  });

  if (!entries.length) {
    detail.innerHTML = `
      <div class="water-cal__detail-card">
        <div class="water-cal__detail-date">${escapeHtml(dateStr)}</div>
        <div class="water-cal__detail-empty">No water turns on this day</div>
      </div>`;
    return;
  }

  const items = entries.map((e) => {
    const colorIdx = rotations.indexOf(e.rotation) % ROTATION_COLORS.length;
    let statusLabel, statusClass;
    switch (e.status) {
      case "completed":
        statusLabel = "✅ Done";
        statusClass = "water-cal__detail-status--done";
        break;
      case "postponed":
        statusLabel = "⏭️ Postponed";
        statusClass = "water-cal__detail-status--postponed";
        break;
      case "today":
        statusLabel = "💧 Today";
        statusClass = "water-cal__detail-status--today";
        break;
      default:
        statusLabel = "📅 Scheduled";
        statusClass = "water-cal__detail-status--upcoming";
    }

    return `
      <div class="water-cal__detail-item">
        <span class="water-cal__detail-dot" style="background:${ROTATION_COLORS[colorIdx >= 0 ? colorIdx : 0]}"></span>
        <span>${escapeHtml(e.rotation.name)}</span>
        <span class="water-cal__detail-status ${statusClass}">${statusLabel}</span>
      </div>`;
  }).join("");

  detail.innerHTML = `
    <div class="water-cal__detail-card">
      <div class="water-cal__detail-date">${escapeHtml(dateStr)}</div>
      ${items}
    </div>`;
}

function initWaterCalendar() {
  // Open calendar button
  const calBtn = document.querySelector("#waterCalendarBtn");
  if (calBtn) calBtn.addEventListener("click", openWaterCalendar);

  // Close calendar
  document.querySelectorAll('[data-action="close-water-calendar"]').forEach((btn) => {
    btn.addEventListener("click", closeWaterCalendar);
  });

  // Month navigation
  const nav = document.querySelector("#waterCalNav");
  if (nav) {
    nav.addEventListener("click", (e) => {
      const btn = e.target.closest("[data-cal-dir]");
      if (!btn) return;
      const [y, m] = waterCalMonth.split("-").map(Number);
      const d = new Date(y, m - 1 + (btn.dataset.calDir === "next" ? 1 : -1), 1);
      waterCalMonth = `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, "0")}`;
      renderWaterCalendar();
    });
  }

  // Delegated click handler for calendar day cells (single listener, not per-cell)
  const grid = document.querySelector("#waterCalGrid");
  if (grid) {
    grid.addEventListener("click", (e) => {
      const cell = e.target.closest("[data-cal-date]");
      if (!cell) return;

      waterCalSelectedDate = cell.dataset.calDate;
      // Update selection visual
      grid.querySelectorAll(".water-cal__cell--selected").forEach((c) =>
        c.classList.remove("water-cal__cell--selected")
      );
      cell.classList.add("water-cal__cell--selected");

      // Use stored data from latest render
      const calData = grid._waterCalData;
      if (calData) {
        renderCalendarDayDetail(calData.dateMap, calData.rotations);
      }
    });
  }
}

// ── Recent Transactions (Dashboard) ─────────────────────────────────────────
function renderRecentTransactions() {
  if (!el.recentTransactions) return;
  let recentSource = getVisibleExpenses();
  if (!privateUnlocked) {
    recentSource = recentSource.filter((e) => !e.isPrivate);
  }
  const recent = recentSource.slice(0, 5);
  if (!recent.length) {
    el.recentTransactions.innerHTML = renderEmptyState(
      "transactions",
      "No transactions yet. Tap <strong>+</strong> to add your first expense.",
      { allowHtml: true }
    );
    return;
  }
  el.recentTransactions.innerHTML = recent.map((item) => renderTransactionItem(item)).join("");
  applyStagger(el.recentTransactions, ".history-item");
}

// ── Category Chart (Donut + collapsible details) ────────────────────────────
async function renderCategories() {
  if (!el.categoryChart) return;
  const { renderDonutChart } = await import("./chart-engine.js");
  const month = currentMonthKey();
  const categoryTotals = new Map();

  for (const item of getVisibleExpenses()) {
    const t = normalizeType(item.type);
    if (t !== "debit" || !String(item.dateKey).startsWith(month)) continue;
    const current = categoryTotals.get(item.category) || 0;
    categoryTotals.set(item.category, current + Number(item.amount));
  }

  const sorted = [...categoryTotals.entries()].sort((a, b) => b[1] - a[1]);

  if (!sorted.length) {
    el.categoryChart.innerHTML = renderEmptyState("chart", "No expense data for this month.");
    return;
  }

  const categories = sorted.map(([name, amount]) => ({ name, amount }));
  const donut = renderDonutChart(categories, formatMoney);

  const maximum = sorted[0][1];
  const bars = sorted
    .map(([category, amount]) => {
      const width = Math.max(5, Math.round((amount / maximum) * 100));
      return `
      <div class="category-row">
        <div class="category-meta">
          <span>${escapeHtml(category)}</span>
          <strong>${escapeHtml(formatMoney(amount))}</strong>
        </div>
        <div class="bar-track">
          <div class="bar-fill" style="width:${width}%"></div>
        </div>
      </div>
    `;
    })
    .join("");

  el.categoryChart.innerHTML =
    donut +
    `
    <details class="category-details">
      <summary class="category-details__toggle">Show breakdown details</summary>
      <div class="category-bars">${bars}</div>
    </details>
  `;
}

// ── Monthly Trend Chart (Line + Summary) ────────────────────────────────────
async function renderTrendChart() {
  if (!el.trendChart) return;
  const { renderLineChart } = await import("./chart-engine.js");
  const visible = getVisibleExpenses();
  const monthlyTotals = new Map();

  for (const item of visible) {
    const t = normalizeType(item.type);
    if (t !== "debit") continue;
    const mk = String(item.dateKey).slice(0, 7);
    monthlyTotals.set(mk, (monthlyTotals.get(mk) || 0) + Number(item.amount));
  }

  const sorted = [...monthlyTotals.entries()].sort((a, b) => a[0].localeCompare(b[0])).slice(-6);

  if (sorted.length < 2) {
    el.trendChart.innerHTML = '<p class="trend-chart__placeholder">Need at least 2 months of data to show trends.</p>';
    return;
  }

  const dataPoints = sorted.map(([monthKey, amount]) => ({
    label: new Date(monthKey + "-01").toLocaleDateString(appSettings.locale, { month: "short" }),
    value: amount,
  }));

  const lineChart = renderLineChart(dataPoints, formatMoney);

  // Same-period comparison: first N days of this month vs first N days of last month
  const now = new Date();
  const todayDay = now.getDate();
  const thisMonthKey = currentMonthKey();
  const lastMonthKey = prevMonthKey();
  const thisMonthName = now.toLocaleDateString(appSettings.locale, { month: "short" });
  const prevMonthDate = new Date(now.getFullYear(), now.getMonth() - 1, 1);
  const prevMonthName = prevMonthDate.toLocaleDateString(appSettings.locale, { month: "short" });

  // Current month: spending in first N days (up to today)
  const currPeriod = visible
    .filter((item) => {
      if (normalizeType(item.type) !== "debit") return false;
      const dk = String(item.dateKey);
      if (!dk.startsWith(thisMonthKey)) return false;
      const day = parseInt(dk.slice(8, 10), 10);
      return day >= 1 && day <= todayDay;
    })
    .reduce((sum, item) => sum + Number(item.amount), 0);

  // Last month: spending in first N days (same period)
  const prevPeriod = visible
    .filter((item) => {
      if (normalizeType(item.type) !== "debit") return false;
      const dk = String(item.dateKey);
      if (!dk.startsWith(lastMonthKey)) return false;
      const day = parseInt(dk.slice(8, 10), 10);
      return day >= 1 && day <= todayDay;
    })
    .reduce((sum, item) => sum + Number(item.amount), 0);

  // Short comparison insight
  let insightHtml = "";
  if (prevPeriod > 0) {
    const diff = Math.abs(currPeriod - prevPeriod);
    if (currPeriod < prevPeriod) {
      insightHtml = `<div class="trend-insight trend-insight--good"><span class="trend-insight__icon">🎉</span><span class="trend-insight__text"><strong>${escapeHtml(formatMoney(diff))} saved</strong> vs ${escapeHtml(prevMonthName)}</span></div>`;
    } else if (currPeriod > prevPeriod) {
      insightHtml = `<div class="trend-insight trend-insight--warn"><span class="trend-insight__icon">💡</span><span class="trend-insight__text"><strong>${escapeHtml(formatMoney(diff))} more</strong> than ${escapeHtml(prevMonthName)} · You've got this!</span></div>`;
    } else {
      insightHtml = `<div class="trend-insight trend-insight--good"><span class="trend-insight__icon">✅</span><span class="trend-insight__text">Same pace as ${escapeHtml(prevMonthName)} · Steady!</span></div>`;
    }
  }

  // Side-by-side comparison chips
  const comparisonHtml = prevPeriod > 0 ? `
    <div class="trend-compare">
      <div class="trend-compare__chip">
        <span class="trend-compare__label">${escapeHtml(thisMonthName)} 1–${todayDay}</span>
        <strong class="trend-compare__value">${escapeHtml(formatMoney(currPeriod))}</strong>
      </div>
      <span class="trend-compare__vs">vs</span>
      <div class="trend-compare__chip trend-compare__chip--muted">
        <span class="trend-compare__label">${escapeHtml(prevMonthName)} 1–${todayDay}</span>
        <strong class="trend-compare__value">${escapeHtml(formatMoney(prevPeriod))}</strong>
      </div>
    </div>` : `
    <div class="trend-compare">
      <div class="trend-compare__chip">
        <span class="trend-compare__label">${escapeHtml(thisMonthName)} 1–${todayDay}</span>
        <strong class="trend-compare__value">${escapeHtml(formatMoney(currPeriod))}</strong>
      </div>
    </div>`;

  el.trendChart.innerHTML = `
    ${lineChart}
    ${comparisonHtml}
    ${insightHtml}
  `;
}

// ── Daily Spending Cards (current month in Trends) ──────────────────────────
function renderDailySpendingChart() {
  const container = document.querySelector("#dailySpendingChart");
  const heading = document.querySelector("#dailySpendingHeading");
  if (!container) return;

  const visible = getVisibleExpenses();
  const now = new Date();
  const year = now.getFullYear();
  const month = now.getMonth() + 1;
  const monthKey = currentMonthKey();
  const daysInMonth = new Date(year, month, 0).getDate();
  const todayDay = now.getDate();
  const todayKey = localDateKey();
  const dayNames = ["Sun", "Mon", "Tue", "Wed", "Thu", "Fri", "Sat"];
  const monthName = now.toLocaleDateString(appSettings.locale, { month: "short" });

  // Effective income for daily budget
  const prevMo = prevMonthKey();
  const forNextItems = visible
    .filter((item) => normalizeType(item.type) === "credit" && item.forNextMonth === true && String(item.dateKey).startsWith(prevMo));
  const forNextCredits = forNextItems.reduce((sum, item) => sum + Number(item.amount), 0);
  const forNextDates = new Set(forNextItems.map((item) => item.dateKey));
  const sameDateDebits = visible
    .filter((item) => normalizeType(item.type) === "debit" && forNextDates.has(item.dateKey))
    .reduce((sum, item) => sum + Number(item.amount), 0);
  const effectiveCarryForward = Math.max(0, forNextCredits - sameDateDebits);
  const thisMonthCredits = visible
    .filter((item) => normalizeType(item.type) === "credit" && String(item.dateKey).startsWith(monthKey) && !item.forNextMonth)
    .reduce((sum, item) => sum + Number(item.amount), 0);
  const monthIncome = effectiveCarryForward + thisMonthCredits;
  const dailyBudget = monthIncome > 0 ? Math.round(monthIncome / daysInMonth) : 0;

  // Build daily totals
  const dailyTotals = new Array(daysInMonth).fill(0);
  for (const item of visible) {
    if (normalizeType(item.type) !== "debit") continue;
    const dk = String(item.dateKey);
    if (!dk.startsWith(monthKey)) continue;
    const day = parseInt(dk.slice(8, 10), 10);
    if (day >= 1 && day <= daysInMonth) dailyTotals[day - 1] += Number(item.amount);
  }

  // Dynamic heading
  if (heading) heading.textContent = `Daily Spending — ${monthName} 1–${todayDay}`;

  // Days to show: all up to today (most recent first)
  const days = [];
  for (let d = todayDay; d >= 1; d--) {
    const spent = dailyTotals[d - 1];
    const date = new Date(year, month - 1, d);
    const dayName = dayNames[date.getDay()];
    const dk = `${monthKey}-${String(d).padStart(2, "0")}`;
    const isToday = dk === todayKey;
    const pct = dailyBudget > 0 ? Math.min((spent / dailyBudget) * 100, 100) : 0;
    const overBudget = dailyBudget > 0 && spent > dailyBudget;
    days.push({ day: d, spent, dayName, dk, isToday, pct, overBudget });
  }

  // Show max 7 days, with toggle for rest
  const showLimit = 7;
  const hasMore = days.length > showLimit;

  // Stats
  const totalSpent = dailyTotals.slice(0, todayDay).reduce((s, v) => s + v, 0);
  const zeroDays = dailyTotals.slice(0, todayDay).filter((v) => v === 0).length;
  const overDays = dailyTotals.slice(0, todayDay).filter((v) => dailyBudget > 0 && v > dailyBudget).length;

  function renderDayCard(d) {
    const todayLabel = d.isToday ? '<span class="day-card__today">Today</span>' : "";
    const amountHtml = d.spent > 0
      ? `<span class="day-card__amount">${escapeHtml(formatMoney(d.spent))}</span>`
      : '<span class="day-card__amount day-card__amount--zero">No spend</span>';

    let badge = "";
    if (d.spent === 0) badge = '<span class="day-card__badge day-card__badge--saved">✨ Saved</span>';
    else if (d.overBudget) badge = '<span class="day-card__badge day-card__badge--over">Over budget</span>';
    else badge = '<span class="day-card__badge day-card__badge--ok">On track</span>';

    const barClass = d.overBudget ? "day-card__bar-fill--over" : d.spent === 0 ? "" : "day-card__bar-fill--ok";
    const budgetLabel = dailyBudget > 0
      ? `<span class="day-card__budget-text">${escapeHtml(formatMoney(d.spent))} / ${escapeHtml(formatMoney(dailyBudget))}</span>`
      : "";

    return `
      <div class="day-card ${d.isToday ? "day-card--today" : ""} ${d.spent === 0 ? "day-card--zero" : ""}">
        <div class="day-card__header">
          <div class="day-card__date">
            <span class="day-card__day-num">${d.dayName}, ${monthName} ${d.day}</span>
            ${todayLabel}
          </div>
          <div class="day-card__right">
            ${amountHtml}
            ${badge}
          </div>
        </div>
        <div class="day-card__bar-track">
          <div class="day-card__bar-fill ${barClass}" style="width: ${d.pct}%"></div>
        </div>
        ${budgetLabel}
      </div>`;
  }

  const visibleCards = days.slice(0, showLimit).map(renderDayCard).join("");
  const hiddenCards = hasMore ? days.slice(showLimit).map(renderDayCard).join("") : "";

  container.innerHTML = `
    <div class="day-cards">
      ${visibleCards}
      ${hasMore ? `<div class="day-cards__more hidden" id="dayCardsMore">${hiddenCards}</div>
        <button type="button" class="day-cards__toggle" id="dayCardsToggle">
          Show earlier days
          <svg width="12" height="12" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.5" stroke-linecap="round"><polyline points="6 9 12 15 18 9"/></svg>
        </button>` : ""}
    </div>
    <div class="daily-spending__stats">
      <div class="daily-spending__stat">
        <span class="daily-spending__stat-label">Budget/day</span>
        <strong class="daily-spending__stat-value">${escapeHtml(formatMoney(dailyBudget))}</strong>
      </div>
      <div class="daily-spending__stat">
        <span class="daily-spending__stat-label">Over budget</span>
        <strong class="daily-spending__stat-value ${overDays > 0 ? "daily-spending__stat-value--peak" : ""}">${overDays} day${overDays !== 1 ? "s" : ""}</strong>
      </div>
      <div class="daily-spending__stat">
        <span class="daily-spending__stat-label">No-spend days</span>
        <strong class="daily-spending__stat-value ${zeroDays > 0 ? "daily-spending__stat-value--success" : ""}">${zeroDays} 🌟</strong>
      </div>
    </div>
  `;

  // Toggle handler for "show earlier days"
  const toggleBtn = container.querySelector("#dayCardsToggle");
  const moreEl = container.querySelector("#dayCardsMore");
  if (toggleBtn && moreEl) {
    toggleBtn.addEventListener("click", () => {
      const expanded = !moreEl.classList.contains("hidden");
      moreEl.classList.toggle("hidden", expanded);
      toggleBtn.innerHTML = expanded
        ? 'Show earlier days <svg width="12" height="12" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.5" stroke-linecap="round"><polyline points="6 9 12 15 18 9"/></svg>'
        : 'Show less <svg width="12" height="12" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.5" stroke-linecap="round"><polyline points="18 15 12 9 6 15"/></svg>';
    });
  }
}

// ── Daily Summary (Day-wise Debit/Credit Totals) ────────────────────────────
let dailySummaryMonth = null;
let dailySummaryShowBalance = false;

function renderDailySummary() {
  const container = document.querySelector("#dailySummary");
  if (!container) return;

  if (!dailySummaryMonth) dailySummaryMonth = currentMonthKey();
  const month = dailySummaryMonth;
  const today = localDateKey();
  const visible = getVisibleExpenses();

  const daysInMonth = new Date(Number(month.slice(0, 4)), Number(month.slice(5, 7)), 0).getDate();
  const dailyMap = new Map();
  const dailyTransactions = new Map();
  let monthTotalDebit = 0;
  let monthTotalCredit = 0;
  const accountNetMap = new Map();

  for (const item of visible) {
    const dk = String(item.dateKey);
    if (!dk.startsWith(month)) continue;
    const t = normalizeType(item.type);
    if (t !== "debit" && t !== "credit") continue;
    const amt = Number(item.amount);
    if (!dailyMap.has(dk)) dailyMap.set(dk, { debit: 0, credit: 0 });
    const entry = dailyMap.get(dk);
    if (t === "debit") {
      entry.debit += amt;
      monthTotalDebit += amt;
    } else {
      entry.credit += amt;
      monthTotalCredit += amt;
    }
    if (!dailyTransactions.has(dk)) dailyTransactions.set(dk, []);
    dailyTransactions.get(dk).push(item);

    const accId = item.accountId;
    if (accId) {
      if (!accountNetMap.has(accId)) accountNetMap.set(accId, { debit: 0, credit: 0 });
      const accEntry = accountNetMap.get(accId);
      if (t === "debit") accEntry.debit += amt;
      else accEntry.credit += amt;
    }
  }

  const allDays = [];
  for (let d = 1; d <= daysInMonth; d++) {
    const dk = `${month}-${String(d).padStart(2, "0")}`;
    const data = dailyMap.get(dk) || { debit: 0, credit: 0 };
    allDays.push({ dk, ...data });
  }

  const maxDebit = Math.max(...allDays.map((d) => d.debit), 1);
  const isCurrentMonth = month === currentMonthKey();
  const monthDate = new Date(month + "-01");
  const monthLabel = monthDate.toLocaleDateString(appSettings.locale, { month: "long", year: "numeric" });

  const prevMonth = new Date(monthDate.getFullYear(), monthDate.getMonth() - 1, 1);
  const nextMonth = new Date(monthDate.getFullYear(), monthDate.getMonth() + 1, 1);
  const canGoNext = !isCurrentMonth;
  const prevKey = `${prevMonth.getFullYear()}-${String(prevMonth.getMonth() + 1).padStart(2, "0")}`;
  const nextKey = `${nextMonth.getFullYear()}-${String(nextMonth.getMonth() + 1).padStart(2, "0")}`;

  const grandTotal = monthTotalDebit + monthTotalCredit || 1;
  const debitPct = Math.round((monthTotalDebit / grandTotal) * 100);
  const creditPct = 100 - debitPct;
  const monthNet = monthTotalCredit - monthTotalDebit;
  const netClass = monthNet >= 0 ? "positive" : "negative";

  let html = `<div class="daily-summary__visual-totals">`;
  html += `<div class="daily-summary__visual-card daily-summary__visual-card--debit"><span class="daily-summary__visual-icon"><svg width="18" height="18" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.5" stroke-linecap="round" stroke-linejoin="round"><line x1="12" y1="5" x2="12" y2="19"/><polyline points="19 12 12 19 5 12"/></svg></span><span class="daily-summary__visual-label">Total Debit</span><strong class="daily-summary__visual-amount">${formatMoney(monthTotalDebit)}</strong></div>`;
  html += `<div class="daily-summary__visual-card daily-summary__visual-card--credit"><span class="daily-summary__visual-icon"><svg width="18" height="18" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.5" stroke-linecap="round" stroke-linejoin="round"><line x1="12" y1="19" x2="12" y2="5"/><polyline points="5 12 12 5 19 12"/></svg></span><span class="daily-summary__visual-label">Total Credit</span><strong class="daily-summary__visual-amount">${formatMoney(monthTotalCredit)}</strong></div>`;
  html += `</div>`;
  html += `<div class="daily-summary__ratio-bar"><div class="daily-summary__ratio-debit" style="width:${debitPct}%"><span>${debitPct}%</span></div><div class="daily-summary__ratio-credit" style="width:${creditPct}%"><span>${creditPct}%</span></div></div>`;
  html += `<div class="daily-summary__net-flow"><span>Net Flow:</span><strong class="${netClass}">${monthNet >= 0 ? "+" : ""}${formatMoney(Math.abs(monthNet))}</strong></div>`;

  if (accountNetMap.size > 1) {
    html += `<div class="daily-summary__account-nets">`;
    for (const [accId, data] of accountNetMap) {
      const accName = getAccountName(accId) || "Unknown";
      const accNet = data.credit - data.debit;
      const accNetClass = accNet >= 0 ? "positive" : "negative";
      html += `<div class="daily-summary__account-net-item">`;
      html += `<span class="daily-summary__account-net-name">${escapeHtml(accName)}</span>`;
      html += `<span class="daily-summary__account-net-value ${accNetClass}">${accNet >= 0 ? "+" : ""}${formatMoney(Math.abs(accNet))}</span>`;
      html += `</div>`;
    }
    html += `</div>`;
  }

  html += `<div class="daily-summary__header">`;
  html += `<button class="daily-summary__nav-btn" data-ds-nav="${prevKey}" aria-label="Previous month"><svg width="16" height="16" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.5" stroke-linecap="round" stroke-linejoin="round"><polyline points="15 18 9 12 15 6"/></svg></button>`;
  html += `<span class="daily-summary__month">${escapeHtml(monthLabel)}</span>`;
  html += `<button class="daily-summary__nav-btn${canGoNext ? "" : " daily-summary__nav-btn--disabled"}" data-ds-nav="${nextKey}" ${canGoNext ? "" : "disabled"} aria-label="Next month"><svg width="16" height="16" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.5" stroke-linecap="round" stroke-linejoin="round"><polyline points="9 18 15 12 9 6"/></svg></button>`;
  html += `<button class="daily-summary__toggle-bal${dailySummaryShowBalance ? " active" : ""}" data-ds-toggle-bal aria-label="${dailySummaryShowBalance ? "Hide running balance" : "Show running balance"}"><svg width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><path d="M21 12V7H5a2 2 0 0 1 0-4h14v4"/><path d="M3 5v14a2 2 0 0 0 2 2h16v-5"/><path d="M18 12a2 2 0 0 0 0 4h4v-4Z"/></svg><span class="daily-summary__toggle-label">${dailySummaryShowBalance ? "Balance" : "Balance"}</span></button>`;
  html += `</div>`;

  html += '<div class="daily-summary__scroll">';
  html += '<div class="daily-summary__table">';
  html += `<div class="daily-summary__row daily-summary__row--head"><span class="daily-summary__cell daily-summary__cell--date">Date</span><span class="daily-summary__cell daily-summary__cell--spark"></span><span class="daily-summary__cell daily-summary__cell--debit">Debit</span><span class="daily-summary__cell daily-summary__cell--credit">Credit</span><span class="daily-summary__cell daily-summary__cell--net">Net</span>${dailySummaryShowBalance ? '<span class="daily-summary__cell daily-summary__cell--bal">Balance</span>' : ""}</div>`;

  let totalDebit = 0;
  let totalCredit = 0;
  let runningBalance = 0;

  const sortedDays = [...allDays].reverse();
  const weekRows = [];
  let currentWeek = null;
  let weekDebit = 0;
  let weekCredit = 0;

  const runningBalances = new Map();
  let cumBal = 0;
  for (const day of allDays) {
    cumBal += day.credit - day.debit;
    runningBalances.set(day.dk, cumBal);
  }

  for (const day of sortedDays) {
    const { dk, debit, credit } = day;
    const dayDate = new Date(dk + "T00:00:00");
    const weekNum = getISOWeek(dayDate);
    const isFutureDay = isCurrentMonth && dk > today;

    if (isFutureDay) continue;

    if (currentWeek !== null && currentWeek !== weekNum) {
      html += renderWeekSeparator(weekCredit, weekDebit, currentWeek);
      weekDebit = 0;
      weekCredit = 0;
    }
    currentWeek = weekNum;

    totalDebit += debit;
    totalCredit += credit;
    weekDebit += debit;
    weekCredit += credit;

    const net = credit - debit;
    const isToday = dk === today;
    const isNoSpend = debit === 0 && credit === 0;
    const heatPct = debit / maxDebit;
    const dayLabel = dayDate.toLocaleDateString(appSettings.locale, { weekday: "short", day: "numeric" });
    const netClass = net >= 0 ? "positive" : "negative";
    const sparkWidth = Math.round((debit / maxDebit) * 100);
    const bal = runningBalances.get(dk) || 0;

    let rowClass = "daily-summary__row";
    if (isToday) rowClass += " daily-summary__row--today";
    if (isNoSpend) rowClass += " daily-summary__row--no-spend";

    const heatBg = debit > 0 ? `rgba(var(--heat-rgb), ${(heatPct * 0.1).toFixed(3)})` : "transparent";
    const hasTransactions = dailyTransactions.has(dk) && dailyTransactions.get(dk).length > 0;

    html += `<div class="${rowClass}" style="background:${heatBg}" ${hasTransactions ? `data-ds-expand="${dk}"` : ""}>`;
    html += `<span class="daily-summary__cell daily-summary__cell--date">${isNoSpend ? '<span class="daily-summary__no-spend-icon"><svg width="12" height="12" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="3" stroke-linecap="round" stroke-linejoin="round"><polyline points="20 6 9 17 4 12"/></svg></span>' : ""}${escapeHtml(dayLabel)}${isToday ? '<span class="daily-summary__today-badge">Today</span>' : ""}</span>`;
    html += `<span class="daily-summary__cell daily-summary__cell--spark"><span class="daily-summary__spark-bar" style="width:${sparkWidth}%"></span></span>`;
    html += `<span class="daily-summary__cell daily-summary__cell--debit">${debit > 0 ? formatMoney(debit) : "—"}</span>`;
    html += `<span class="daily-summary__cell daily-summary__cell--credit">${credit > 0 ? formatMoney(credit) : "—"}</span>`;
    html += `<span class="daily-summary__cell daily-summary__cell--net ${netClass}">${isNoSpend ? "—" : (net >= 0 ? "+" : "") + formatMoney(Math.abs(net))}</span>`;
    if (dailySummaryShowBalance) {
      const balClass = bal >= 0 ? "positive" : "negative";
      html += `<span class="daily-summary__cell daily-summary__cell--bal ${balClass}">${bal >= 0 ? "+" : ""}${formatMoney(Math.abs(bal))}</span>`;
    }
    html += `${hasTransactions ? '<span class="daily-summary__expand-icon"><svg width="10" height="10" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="3" stroke-linecap="round" stroke-linejoin="round"><polyline points="6 9 12 15 18 9"/></svg></span>' : ""}</div>`;

    if (hasTransactions) {
      html += `<div class="daily-summary__detail" id="ds-detail-${dk}" hidden>`;
      for (const txn of dailyTransactions.get(dk)) {
        const txnType = normalizeType(txn.type);
        const txnClass = txnType === "credit" ? "positive" : "negative";
        html += `<div class="daily-summary__txn">`;
        html += `<span class="daily-summary__txn-desc">${escapeHtml(txn.category || txn.description || "Transaction")}</span>`;
        html += `<span class="daily-summary__txn-amt ${txnClass}">${txnType === "credit" ? "+" : "-"}${formatMoney(txn.amount)}</span>`;
        html += `</div>`;
      }
      html += `</div>`;
    }
  }

  if (currentWeek !== null) {
    html += renderWeekSeparator(weekCredit, weekDebit, currentWeek);
  }

  html += "</div>"; // closes .daily-summary__table

  const totalNet = totalCredit - totalDebit;
  const totalNetClass = totalNet >= 0 ? "positive" : "negative";
  html += `<div class="daily-summary__footer">`;
  html += `<div class="daily-summary__row daily-summary__row--total">`;
  html += `<span class="daily-summary__cell daily-summary__cell--date">Total</span>`;
  html += `<span class="daily-summary__cell daily-summary__cell--spark"></span>`;
  html += `<span class="daily-summary__cell daily-summary__cell--debit">${formatMoney(totalDebit)}</span>`;
  html += `<span class="daily-summary__cell daily-summary__cell--credit">${formatMoney(totalCredit)}</span>`;
  html += `<span class="daily-summary__cell daily-summary__cell--net ${totalNetClass}">${totalNet >= 0 ? "+" : ""}${formatMoney(Math.abs(totalNet))}</span>`;
  if (dailySummaryShowBalance) {
    html += `<span class="daily-summary__cell daily-summary__cell--bal"></span>`;
  }
  html += "</div>";
  html += "</div>"; // closes .daily-summary__footer

  html += "</div>"; // closes .daily-summary__scroll
  container.innerHTML = html;

  container.querySelectorAll("[data-ds-nav]").forEach((btn) => {
    btn.addEventListener("click", () => {
      dailySummaryMonth = btn.dataset.dsNav;
      renderDailySummary();
    });
  });

  container.querySelector("[data-ds-toggle-bal]")?.addEventListener("click", () => {
    dailySummaryShowBalance = !dailySummaryShowBalance;
    renderDailySummary();
  });

  container.querySelectorAll("[data-ds-expand]").forEach((row) => {
    row.addEventListener("click", () => {
      const dk = row.dataset.dsExpand;
      const detail = document.getElementById(`ds-detail-${dk}`);
      if (!detail) return;
      const isHidden = detail.hidden;
      container.querySelectorAll(".daily-summary__detail").forEach((d) => {
        d.hidden = true;
      });
      container.querySelectorAll(".daily-summary__row--expanded").forEach((r) => {
        r.classList.remove("daily-summary__row--expanded");
      });
      if (isHidden) {
        detail.hidden = false;
        row.classList.add("daily-summary__row--expanded");
      }
    });
  });
}

function getISOWeek(date) {
  const d = new Date(date.getTime());
  d.setHours(0, 0, 0, 0);
  d.setDate(d.getDate() + 3 - ((d.getDay() + 6) % 7));
  const week1 = new Date(d.getFullYear(), 0, 4);
  return 1 + Math.round(((d - week1) / 86400000 - 3 + ((week1.getDay() + 6) % 7)) / 7);
}

function renderWeekSeparator(weekCredit, weekDebit, weekNum) {
  const weekNet = weekCredit - weekDebit;
  const netClass = weekNet >= 0 ? "positive" : "negative";
  return `<div class="daily-summary__week-sep"><span class="daily-summary__week-label">Week ${weekNum}</span><span class="daily-summary__week-total"><span class="daily-summary__week-debit">${formatMoney(weekDebit)}</span><span class="daily-summary__week-divider">/</span><span class="daily-summary__week-credit">${formatMoney(weekCredit)}</span><span class="daily-summary__week-net ${netClass}">${weekNet >= 0 ? "+" : ""}${formatMoney(Math.abs(weekNet))}</span></span></div>`;
}

// ── Spending Heatmap ────────────────────────────────────────────────────────
let heatmapMonthKey = null;

function getHeatmapMonthKey() {
  if (!heatmapMonthKey) heatmapMonthKey = currentMonthKey();
  return heatmapMonthKey;
}

function shiftHeatmapMonth(offset) {
  const current = getHeatmapMonthKey();
  const y = Number(current.slice(0, 4));
  const m = Number(current.slice(5, 7));
  const d = new Date(y, m - 1 + offset, 1);
  heatmapMonthKey = `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, "0")}`;
  renderSpendingHeatmap();
  renderSpendingAnalysis();
}

async function renderSpendingHeatmap() {
  const container = document.querySelector("#spendingHeatmap");
  if (!container) return;
  const [{ renderDailyHeatmap }, { getEventsForMonth }] = await Promise.all([
    import("./chart-engine.js"),
    import("./tn-calendar.js"),
  ]);

  const month = getHeatmapMonthKey();
  const visible = getVisibleExpenses();
  const daysInMonth = new Date(Number(month.slice(0, 4)), Number(month.slice(5, 7)), 0).getDate();

  const dailySpend = new Array(daysInMonth).fill(0);

  for (const item of visible) {
    const t = normalizeType(item.type);
    if (t === "debit" && String(item.dateKey).startsWith(month)) {
      const day = Number(String(item.dateKey).slice(8, 10));
      if (day >= 1 && day <= daysInMonth) dailySpend[day - 1] += Number(item.amount);
    }
  }

  const dailyData = dailySpend.map((amount, i) => ({ day: i + 1, amount }));
  const currentMonthLabel = new Date(month + "-01").toLocaleDateString(appSettings.locale, {
    month: "long",
    year: "numeric",
  });
  const yearNum = Number(month.slice(0, 4));
  const monthNum = Number(month.slice(5, 7));
  const isCurrentMonth = month === currentMonthKey();
  const eventMap = getEventsForMonth(month);
  const heatmap = renderDailyHeatmap(dailyData, currentMonthLabel, formatMoney, yearNum, monthNum, isCurrentMonth, eventMap);

  if (!heatmap) {
    container.innerHTML =
      '<p class="spending-analysis__placeholder">Spend consistently to see daily patterns here.</p>';
    return;
  }

  container.innerHTML = heatmap;

  const prevBtn = container.querySelector("#heatmapPrevMonth");
  const nextBtn = container.querySelector("#heatmapNextMonth");
  if (prevBtn) prevBtn.addEventListener("click", () => shiftHeatmapMonth(-1));
  if (nextBtn) nextBtn.addEventListener("click", () => shiftHeatmapMonth(1));

  container.querySelectorAll("[data-heatmap-day]").forEach((cell) => {
    cell.addEventListener("click", () => {
      const day = Number(cell.dataset.heatmapDay);
      showHeatmapDayDetail(day, month, container);
    });
  });

  if (isCurrentMonth) {
    const today = new Date().getDate();
    showHeatmapDayDetail(today, month, container);
  }
}

async function showHeatmapDayDetail(day, month, container) {
  const detailEl = container.querySelector("#heatmapDayDetail");
  if (!detailEl) return;

  const dk = `${month}-${String(day).padStart(2, "0")}`;
  const today = new Date();
  const todayDk = `${today.getFullYear()}-${String(today.getMonth() + 1).padStart(2, "0")}-${String(today.getDate()).padStart(2, "0")}`;
  const visible = getVisibleExpenses();
  const dayTxns = visible.filter((item) => String(item.dateKey) === dk);

  // Load full Tamil calendar info for this day
  const { getDayInfo } = await import("./tn-calendar.js");
  const dayInfo = getDayInfo(dk);
  const events = dayInfo.events;

  container.querySelectorAll(".heatmap__cell--selected").forEach((c) => c.classList.remove("heatmap__cell--selected"));
  const activeCell = container.querySelector(`[data-heatmap-day="${day}"]`);
  if (activeCell) activeCell.classList.add("heatmap__cell--selected");

  // Panchang card — premium Tamil calendar info
  let panchangCard = "";
  if (dayInfo.tamilDate) {
    const td = dayInfo.tamilDate;
    const m = dayInfo.moon;
    const th = dayInfo.thithi;
    const suba = dayInfo.suba;
    const rahu = dayInfo.rahuKalam;
    const yama = dayInfo.yamagandam;
    const gulika = dayInfo.gulikaKalam;

    // Collect special badges
    const badges = [];
    if (m.isSpecial) badges.push(`<span class="panchang__badge panchang__badge--${m.phase}">${m.emoji} ${escapeHtml(m.nameTA)}</span>`);
    if (th.isEkadashi) badges.push(`<span class="panchang__badge panchang__badge--ekadashi">🙏 ஏகாதசி</span>`);
    if (th.isPradosham) badges.push(`<span class="panchang__badge panchang__badge--pradosham">🔱 பிரதோஷம்</span>`);
    if (th.isChaturthi) badges.push(`<span class="panchang__badge panchang__badge--chaturthi">🐘 சதுர்த்தி</span>`);

    // Suba Muhurtam badge
    if (suba.level === "suba") {
      badges.push(`<span class="panchang__badge panchang__badge--suba">✨ ${escapeHtml(suba.labelTA)}</span>`);
    } else if (suba.level === "avoid") {
      badges.push(`<span class="panchang__badge panchang__badge--avoid">⚠️ ${escapeHtml(suba.labelTA)}</span>`);
    }

    // Sunrise/Sunset & Kalam info strip
    const kalamStrip = `
      <div class="panchang__sun-strip">
        <span class="panchang__sun-item">
          <span class="panchang__sun-icon">🌅</span>
          <span class="panchang__sun-time">${escapeHtml(dayInfo.sunrise)}</span>
        </span>
        <span class="panchang__sun-item">
          <span class="panchang__sun-icon">🌇</span>
          <span class="panchang__sun-time">${escapeHtml(dayInfo.sunset)}</span>
        </span>
      </div>
      <div class="panchang__kalam-strip">
        <span class="panchang__kalam panchang__kalam--rahu">
          <span class="panchang__kalam-icon">🕐</span>
          <span class="panchang__kalam-label">${escapeHtml(rahu.labelTA)}</span>
          <span class="panchang__kalam-time">${escapeHtml(rahu.from)} – ${escapeHtml(rahu.to)}</span>
        </span>
        <span class="panchang__kalam panchang__kalam--yama">
          <span class="panchang__kalam-icon">🕐</span>
          <span class="panchang__kalam-label">${escapeHtml(yama.labelTA)}</span>
          <span class="panchang__kalam-time">${escapeHtml(yama.from)} – ${escapeHtml(yama.to)}</span>
        </span>
        <span class="panchang__kalam panchang__kalam--gulika">
          <span class="panchang__kalam-icon">🕐</span>
          <span class="panchang__kalam-label">${escapeHtml(gulika.labelTA)}</span>
          <span class="panchang__kalam-time">${escapeHtml(gulika.from)} – ${escapeHtml(gulika.to)}</span>
        </span>
      </div>`;

    panchangCard = `
      <div class="panchang-card">
        <div class="panchang__left">
          <div class="panchang__moon-orb panchang__moon-orb--${m.phase}">${m.emoji}</div>
        </div>
        <div class="panchang__right">
          <div class="panchang__month">${escapeHtml(td.month.name)} ${td.tamilDay}</div>
          <div class="panchang__year">${escapeHtml(td.tamilYear)}</div>
          <div class="panchang__thithi">${escapeHtml(th.pakshaTA)} · ${escapeHtml(th.name)}</div>
          ${badges.length ? `<div class="panchang__badges">${badges.join("")}</div>` : ""}
        </div>
      </div>
      ${kalamStrip}`;
  }

  // Festival/holiday banner for this day
  const eventBanner = events.length
    ? `<div class="heatmap__detail-events">${events.map((e) =>
        `<span class="heatmap__detail-event heatmap__detail-event--${e.type || "festival"}">${e.emoji || "🎯"} ${escapeHtml(e.nameTA || e.name)}</span>`
      ).join("")}</div>`
    : "";

  if (!dayTxns.length) {
    const dayDate = new Date(dk + "T00:00:00");
    const label = dayDate.toLocaleDateString(appSettings.locale, { weekday: "long", day: "numeric", month: "short" });
    detailEl.innerHTML = `
      <div class="heatmap__detail-header">
        <span class="heatmap__detail-date">${escapeHtml(label)}</span>
        <button class="heatmap__detail-close" data-close-detail aria-label="Close">
          <svg width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.5" stroke-linecap="round" stroke-linejoin="round"><line x1="18" y1="6" x2="6" y2="18"/><line x1="6" y1="6" x2="18" y2="18"/></svg>
        </button>
      </div>
      ${panchangCard}
      ${eventBanner}
      <p class="heatmap__detail-empty ${dk < todayDk ? 'heatmap__detail-empty--savings' : ''}">${dk < todayDk ? '💚 No spending — savings day!' : 'No transactions on this day.'}</p>
    `;
    detailEl.hidden = false;
    detailEl.querySelector("[data-close-detail]").addEventListener("click", () => {
      detailEl.hidden = true;
      container
        .querySelectorAll(".heatmap__cell--selected")
        .forEach((c) => c.classList.remove("heatmap__cell--selected"));
    });
    return;
  }

  const dayDate = new Date(dk + "T00:00:00");
  const label = dayDate.toLocaleDateString(appSettings.locale, { weekday: "long", day: "numeric", month: "short" });

  let totalDebit = 0;
  let totalCredit = 0;
  const txnRows = dayTxns
    .map((txn) => {
      const t = normalizeType(txn.type);
      const amt = Number(txn.amount);
      if (t === "debit") totalDebit += amt;
      else totalCredit += amt;
      const amtClass = t === "credit" ? "positive" : "negative";
      const sign = t === "credit" ? "+" : "-";
      const desc = txn.description || txn.category || "Transaction";
      return `
      <div class="heatmap__detail-txn">
        <span class="heatmap__detail-txn-cat">${escapeHtml(txn.category || "—")}</span>
        <span class="heatmap__detail-txn-desc">${escapeHtml(desc)}</span>
        <span class="heatmap__detail-txn-amt ${amtClass}">${sign}${escapeHtml(formatMoney(amt))}</span>
      </div>
    `;
    })
    .join("");

  detailEl.innerHTML = `
    <div class="heatmap__detail-header">
      <span class="heatmap__detail-date">${escapeHtml(label)}</span>
      <button class="heatmap__detail-close" data-close-detail aria-label="Close">
        <svg width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.5" stroke-linecap="round" stroke-linejoin="round"><line x1="18" y1="6" x2="6" y2="18"/><line x1="6" y1="6" x2="18" y2="18"/></svg>
      </button>
    </div>
    ${panchangCard}
    ${eventBanner}
    <div class="heatmap__detail-summary">
      <span class="heatmap__detail-spent">Spent: <strong>${escapeHtml(formatMoney(totalDebit))}</strong></span>
      ${totalCredit > 0 ? `<span class="heatmap__detail-income">Income: <strong>${escapeHtml(formatMoney(totalCredit))}</strong></span>` : ""}
    </div>
    <div class="heatmap__detail-list">${txnRows}</div>
  `;
  detailEl.hidden = false;

  detailEl.querySelector("[data-close-detail]").addEventListener("click", () => {
    detailEl.hidden = true;
    container
      .querySelectorAll(".heatmap__cell--selected")
      .forEach((c) => c.classList.remove("heatmap__cell--selected"));
  });
}

// ── Income vs Expense Chart ─────────────────────────────────────────────────
async function renderIncomeExpenseChart() {
  const container = document.querySelector("#incomeExpenseChart");
  if (!container) return;
  const { renderIncomeExpenseBar } = await import("./chart-engine.js");

  const visible = getVisibleExpenses();
  const monthlyIncome = new Map();
  const monthlyExpense = new Map();

  for (const item of visible) {
    const t = normalizeType(item.type);
    const mk = String(item.dateKey).slice(0, 7);
    const amt = Number(item.amount);
    if (t === "debit") monthlyExpense.set(mk, (monthlyExpense.get(mk) || 0) + amt);
    if (t === "credit") monthlyIncome.set(mk, (monthlyIncome.get(mk) || 0) + amt);
  }

  const allMonths = new Set([...monthlyIncome.keys(), ...monthlyExpense.keys()]);
  const sortedMonths = [...allMonths].sort().slice(-6);
  const ieData = sortedMonths.map((mk) => ({
    label: new Date(mk + "-01").toLocaleDateString(appSettings.locale, { month: "short" }),
    income: monthlyIncome.get(mk) || 0,
    expense: monthlyExpense.get(mk) || 0,
  }));
  const ieChart = renderIncomeExpenseBar(ieData, formatMoney);

  if (!ieChart) {
    container.innerHTML =
      '<p class="spending-analysis__placeholder">Track income and expenses to compare them over time.</p>';
    return;
  }

  container.innerHTML = ieChart;
}

// ── Month Pace Card (Trends tab) ───────────────────────────────────────────
function renderMonthPace() {
  const container = document.querySelector("#monthPaceCard");
  if (!container) return;

  const visible = getVisibleExpenses();
  const month = currentMonthKey();
  const prevMo = prevMonthKey();
  const now = new Date();
  const dayOfMonth = now.getDate();
  const daysInMonth = new Date(now.getFullYear(), now.getMonth() + 1, 0).getDate();

  // This month's spending so far
  const thisMonthSpent = visible
    .filter((item) => isDebitForMonth(item, month))
    .reduce((sum, item) => sum + Number(item.amount), 0);

  // Last month same-period spending (first N days)
  const lastMonthSamePeriod = visible
    .filter((item) => {
      if (normalizeType(item.type) !== "debit") return false;
      const dk = String(item.dateKey);
      if (!dk.startsWith(prevMo)) return false;
      const day = parseInt(dk.slice(8, 10), 10);
      return day >= 1 && day <= dayOfMonth;
    })
    .reduce((sum, item) => sum + Number(item.amount), 0);

  // Last month total
  const lastMonthTotal = visible
    .filter((item) => normalizeType(item.type) === "debit" && String(item.dateKey).startsWith(prevMo))
    .reduce((sum, item) => sum + Number(item.amount), 0);

  // Effective income (same logic as KPI strip)
  const forNextItems = visible
    .filter((item) => normalizeType(item.type) === "credit" && item.forNextMonth === true && String(item.dateKey).startsWith(prevMo));
  const forNextCredits = forNextItems.reduce((sum, item) => sum + Number(item.amount), 0);
  const forNextDates = new Set(forNextItems.map((item) => item.dateKey));
  const sameDateDebits = visible
    .filter((item) => normalizeType(item.type) === "debit" && forNextDates.has(item.dateKey))
    .reduce((sum, item) => sum + Number(item.amount), 0);
  const effectiveCarryForward = Math.max(0, forNextCredits - sameDateDebits);
  const thisMonthCredits = visible
    .filter((item) => normalizeType(item.type) === "credit" && String(item.dateKey).startsWith(month) && !item.forNextMonth)
    .reduce((sum, item) => sum + Number(item.amount), 0);
  const monthIncome = effectiveCarryForward + thisMonthCredits;

  // Projections
  const projected = dayOfMonth > 0 ? Math.round((thisMonthSpent / dayOfMonth) * daysInMonth) : 0;
  const remainingDays = daysInMonth - dayOfMonth;
  const surplus = monthIncome - thisMonthSpent;
  const dailyBudgetLeft = remainingDays > 0 ? surplus / remainingDays : surplus;

  // Status
  let statusText, statusClass;
  const paceRatio = lastMonthSamePeriod > 0
    ? ((thisMonthSpent - lastMonthSamePeriod) / lastMonthSamePeriod) * 100
    : 0;

  const savingsRatePace = monthIncome > 0 ? Math.round((surplus / monthIncome) * 100) : 0;

  if (monthIncome > 0 && projected > monthIncome) {
    statusText = "⚡ Act now";
    statusClass = "month-pace__stat-value--warning";
  } else if (savingsRatePace >= 80) {
    statusText = "🏆 Champion";
    statusClass = "month-pace__stat-value--success";
  } else if (savingsRatePace >= 50) {
    statusText = "🔥 Strong";
    statusClass = "month-pace__stat-value--success";
  } else if (paceRatio < -10) {
    statusText = "💪 Improving";
    statusClass = "month-pace__stat-value--success";
  } else {
    statusText = "✅ On track";
    statusClass = "";
  }

  // Bar widths (relative to max of this vs last)
  const maxSpend = Math.max(thisMonthSpent, lastMonthSamePeriod, 1);
  const thisBarPct = Math.round((thisMonthSpent / maxSpend) * 100);
  const prevBarPct = Math.round((lastMonthSamePeriod / maxSpend) * 100);

  // Update DOM
  const prevMonthName = new Date(prevMo + "-01").toLocaleDateString(appSettings.locale, { month: "short" });

  const elThis = document.querySelector("#paceThisMonth");
  const elLast = document.querySelector("#paceLastMonth");
  const elLastLabel = document.querySelector("#paceLastLabel");
  const elBarCurr = document.querySelector("#paceBarCurrent");
  const elBarPrev = document.querySelector("#paceBarPrev");
  const elProjected = document.querySelector("#paceProjected");
  const elDailyBudget = document.querySelector("#paceDailyBudget");
  const elStatus = document.querySelector("#paceStatus");

  if (elThis) elThis.textContent = formatMoney(thisMonthSpent);
  if (elLast) elLast.textContent = formatMoney(lastMonthSamePeriod);
  if (elLastLabel) elLastLabel.textContent = `${prevMonthName} 1–${dayOfMonth}`;

  // Animate bars after a tick
  requestAnimationFrame(() => {
    if (elBarCurr) elBarCurr.style.width = `${thisBarPct}%`;
    if (elBarPrev) elBarPrev.style.width = `${prevBarPct}%`;
  });

  if (elProjected) {
    elProjected.textContent = formatMoney(projected);
    const projClass = monthIncome > 0 && projected > monthIncome ? "month-pace__stat-value--danger" : "";
    elProjected.className = `month-pace__stat-value ${projClass}`;
  }

  if (elDailyBudget) {
    elDailyBudget.textContent = formatMoney(Math.max(0, dailyBudgetLeft));
    const budgetClass = dailyBudgetLeft < 0
      ? "month-pace__stat-value--danger"
      : dailyBudgetLeft < 500
        ? "month-pace__stat-value--warning"
        : "month-pace__stat-value--success";
    elDailyBudget.className = `month-pace__stat-value ${budgetClass}`;
  }

  if (elStatus) {
    elStatus.textContent = statusText;
    elStatus.className = `month-pace__stat-value ${statusClass}`;
  }

  // Short motivational insight — one line only
  const elInsight = document.querySelector("#paceInsight");
  if (elInsight) {
    let insightLine = "";

    if (monthIncome > 0 && surplus > 0) {
      const projectedSavings = monthIncome - projected;
      if (lastMonthSamePeriod > 0 && thisMonthSpent < lastMonthSamePeriod) {
        const savedVsLast = lastMonthSamePeriod - thisMonthSpent;
        insightLine = `<span class="month-pace__insight-text month-pace__insight-text--good">🎉 <strong>${escapeHtml(formatMoney(savedVsLast))} less</strong> than ${escapeHtml(prevMonthName)} · Projected savings: <strong>${escapeHtml(formatMoney(projectedSavings > 0 ? projectedSavings : surplus))}</strong></span>`;
      } else if (projectedSavings > 0) {
        insightLine = `<span class="month-pace__insight-text month-pace__insight-text--good">💰 Projected savings: <strong>${escapeHtml(formatMoney(projectedSavings))}</strong> by month-end</span>`;
      }
    } else if (monthIncome > 0 && projected > monthIncome) {
      insightLine = `<span class="month-pace__insight-text month-pace__insight-text--warn">💡 Keep daily spend under <strong>${escapeHtml(formatMoney(Math.round(Math.max(0, dailyBudgetLeft))))}</strong> to stay on track</span>`;
    }

    elInsight.innerHTML = insightLine;
  }
}

// ── Spending Analysis (Summary Stats) ───────────────────────────────────────
async function renderSpendingAnalysis() {
  const container = document.querySelector("#spendingAnalysis");
  if (!container) return;

  const visible = getVisibleExpenses();
  const month = getHeatmapMonthKey();
  const isCurrentMonth = month === currentMonthKey();

  const monthDebits = visible.filter((item) => isDebitForMonth(item, month));
  const totalSpent = monthDebits.reduce((sum, item) => sum + Number(item.amount), 0);
  const txnCount = monthDebits.length;

  if (txnCount === 0) {
    container.innerHTML = '<p class="spending-analysis__placeholder">Keep tracking to see spending analysis here.</p>';
    return;
  }

  const yearNum = Number(month.slice(0, 4));
  const monthNum = Number(month.slice(5, 7));
  const daysInMonth = new Date(yearNum, monthNum, 0).getDate();

  let daysLeftLabel, projectedLabel;
  if (isCurrentMonth) {
    const dayOfMonth = new Date().getDate();
    const daysLeft = daysInMonth - dayOfMonth;
    const projected = dayOfMonth > 0 ? Math.round((totalSpent / dayOfMonth) * daysInMonth) : 0;
    daysLeftLabel = `${daysLeft}`;
    projectedLabel = escapeHtml(formatMoney(projected));
  } else {
    daysLeftLabel = "—";
    projectedLabel = escapeHtml(formatMoney(totalSpent));
  }

  const categoryMap = new Map();
  for (const item of monthDebits) {
    const cat = item.category || "Uncategorized";
    categoryMap.set(cat, (categoryMap.get(cat) || 0) + Number(item.amount));
  }
  const topCategory = [...categoryMap.entries()].sort((a, b) => b[1] - a[1])[0];

  const avgDaily = Math.round(totalSpent / (isCurrentMonth ? new Date().getDate() : daysInMonth));

  container.innerHTML = `
    <div class="spending-stats">
      <div class="spending-stats__item">
        <span class="spending-stats__label">Transactions</span>
        <strong class="spending-stats__value">${txnCount}</strong>
      </div>
      <div class="spending-stats__item">
        <span class="spending-stats__label">${isCurrentMonth ? "Days Left" : "Avg / Day"}</span>
        <strong class="spending-stats__value">${isCurrentMonth ? daysLeftLabel : escapeHtml(formatMoney(avgDaily))}</strong>
      </div>
      <div class="spending-stats__item">
        <span class="spending-stats__label">${isCurrentMonth ? "Projected Total" : "Total Spent"}</span>
        <strong class="spending-stats__value">${projectedLabel}</strong>
      </div>
      <div class="spending-stats__item">
        <span class="spending-stats__label">Top Category</span>
        <strong class="spending-stats__value spending-stats__value--small">${escapeHtml(topCategory ? topCategory[0] : "--")}</strong>
      </div>
    </div>
  `;
}

// ── Smart Insights ─────────────────────────────────────────────────────────
async function renderInsights() {
  const container = document.querySelector("#insightAlerts");
  if (!container) return;
  const { generateInsights } = await import("./insights-engine.js");

  const insights = generateInsights(cachedExpenses, cachedAccounts, cachedBudgets, formatMoney);

  if (!insights.length) {
    container.innerHTML = renderEmptyState("insights", "Add more transactions to see spending insights.");
    return;
  }

  const iconSvgs = {
    "trend-up":
      '<svg xmlns="http://www.w3.org/2000/svg" width="16" height="16" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.5" stroke-linecap="round" stroke-linejoin="round"><polyline points="23 6 13.5 15.5 8.5 10.5 1 18"/><polyline points="17 6 23 6 23 12"/></svg>',
    "trend-down":
      '<svg xmlns="http://www.w3.org/2000/svg" width="16" height="16" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.5" stroke-linecap="round" stroke-linejoin="round"><polyline points="23 18 13.5 8.5 8.5 13.5 1 6"/><polyline points="17 18 23 18 23 12"/></svg>',
    alert:
      '<svg xmlns="http://www.w3.org/2000/svg" width="16" height="16" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.5" stroke-linecap="round" stroke-linejoin="round"><path d="M10.29 3.86L1.82 18a2 2 0 0 0 1.71 3h16.94a2 2 0 0 0 1.71-3L13.71 3.86a2 2 0 0 0-3.42 0z"/><line x1="12" y1="9" x2="12" y2="13"/><line x1="12" y1="17" x2="12.01" y2="17"/></svg>',
    calendar:
      '<svg xmlns="http://www.w3.org/2000/svg" width="16" height="16" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.5" stroke-linecap="round" stroke-linejoin="round"><rect x="3" y="4" width="18" height="18" rx="2" ry="2"/><line x1="16" y1="2" x2="16" y2="6"/><line x1="8" y1="2" x2="8" y2="6"/><line x1="3" y1="10" x2="21" y2="10"/></svg>',
    streak:
      '<svg xmlns="http://www.w3.org/2000/svg" width="16" height="16" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.5" stroke-linecap="round" stroke-linejoin="round"><polygon points="12 2 15.09 8.26 22 9.27 17 14.14 18.18 21.02 12 17.77 5.82 21.02 7 14.14 2 9.27 8.91 8.26 12 2"/></svg>',
    forecast:
      '<svg xmlns="http://www.w3.org/2000/svg" width="16" height="16" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.5" stroke-linecap="round" stroke-linejoin="round"><circle cx="12" cy="12" r="10"/><polyline points="12 6 12 12 16 14"/></svg>',
  };

  container.innerHTML = insights
    .map(
      (insight) => `
    <div class="insight-card insight-card--${escapeHtml(insight.type)}">
      <div class="insight-card__icon">
        ${iconSvgs[insight.icon] || iconSvgs["alert"]}
      </div>
      <div class="insight-card__body">
        <p class="insight-card__title">${escapeHtml(insight.title)}</p>
        <p class="insight-card__desc">${escapeHtml(insight.description)}</p>
      </div>
    </div>
  `
    )
    .join("");
}

// ── Transaction Rendering ───────────────────────────────────────────────────
function getAccountName(accountId) {
  if (!accountId) return "";
  const a = cachedAccounts.find((acc) => acc.id === accountId);
  return a ? a.name : "";
}

function renderTransactionItem(item) {
  const syncLabel = item.syncStatus === "synced" ? "Synced" : item.syncStatus === "error" ? "Sync failed" : "Pending";
  const type = normalizeType(item.type);
  const repeatBadge = item.recurringId ? '<span class="repeat-badge">Recurring</span>' : "";

  if (type === "adjustment") {
    const effect = Number(item.balanceEffect || 0);
    const effectStr = effect >= 0 ? `+${formatMoney(effect)}` : `-${formatMoney(Math.abs(effect))}`;
    const effectClass = effect >= 0 ? "income" : "expense";
    const accountName = getAccountName(item.accountId);
    return `
      <article class="history-item adjustment-item" data-id="${escapeHtml(item.id)}">
        <div class="history-main">
          <div class="history-title">
            <strong>Balance Correction</strong>
            <span class="${effectClass}">${escapeHtml(effectStr)}</span>
          </div>
          <p>${escapeHtml(item.reason || item.description || "Balance correction")}</p>
          <div class="history-meta">
            <span>${escapeHtml(formatDate(item.dateKey))}</span>
            ${accountName ? `<span class="account-tag">${escapeHtml(accountName)}</span>` : ""}
            <span class="sync-${escapeHtml(item.syncStatus)}">${escapeHtml(syncLabel)}</span>
            ${repeatBadge}
          </div>
        </div>
        <div class="item-actions">
          <button data-action="edit" class="small-btn">Edit</button>
          <button data-action="delete" class="small-btn danger">Delete</button>
        </div>
      </article>
    `;
  }

  if (type === "transfer") {
    const fromName = getAccountName(item.fromAccountId);
    const toName = getAccountName(item.toAccountId);
    return `
      <article class="history-item transfer-item" data-id="${escapeHtml(item.id)}">
        <div class="history-main">
          <div class="history-title">
            <strong>Transfer</strong>
            <span class="transfer-amount">${escapeHtml(formatMoney(item.amount))}</span>
          </div>
          <p>${escapeHtml(item.description || "")}</p>
          <div class="transfer-route">${escapeHtml(fromName)} &rarr; ${escapeHtml(toName)}</div>
          <div class="history-meta">
            <span>${escapeHtml(formatDate(item.dateKey))}</span>
            <span class="sync-${escapeHtml(item.syncStatus)}">${escapeHtml(syncLabel)}</span>
            ${repeatBadge}
          </div>
        </div>
        <div class="item-actions">
          <button data-action="edit" class="small-btn">Edit</button>
          <button data-action="delete" class="small-btn danger">Delete</button>
        </div>
      </article>
    `;
  }

  const accountName = getAccountName(item.accountId || item.fromAccountId || item.toAccountId);
  const isCredit = type === "credit";
  const catColor = getCategoryColor(item.category);
  const privateBadge = item.isPrivate ? '<span class="private-badge">🔒</span>' : "";
  const privateToggleLabel = item.isPrivate ? "Unprivate" : "🔒 Private";
  return `
    <article class="history-item${item.isPrivate ? " history-item--private" : ""}" data-id="${escapeHtml(item.id)}">
      <div class="history-main">
        <div class="history-title">
          <strong>${privateBadge}${escapeHtml(item.category || item.description || "")}</strong>
          <span class="${isCredit ? "income" : "expense"} guest-blur">
            ${isCredit ? "+" : "-"}${escapeHtml(formatMoney(item.amount))}
          </span>
        </div>
        <p class="guest-blur">${escapeHtml(item.description || "")}</p>
        <div class="history-meta">
          <span>${escapeHtml(formatDate(item.dateKey))}</span>
          ${item.category ? `<span class="category-tag guest-blur"><span class="category-dot" style="background:${catColor}"></span>${escapeHtml(item.category)}</span>` : ""}
          ${accountName ? `<span class="account-tag guest-blur">${escapeHtml(accountName)}</span>` : ""}
          <span class="sync-${escapeHtml(item.syncStatus)}">${escapeHtml(syncLabel)}</span>
          ${repeatBadge}
        </div>
      </div>
      <div class="item-actions">
        <button data-action="toggle-private" class="small-btn">${privateToggleLabel}</button>
        <button data-action="edit" class="small-btn">Edit</button>
        <button data-action="delete" class="small-btn danger">Delete</button>
      </div>
    </article>
  `;
}

// ── Date-Grouped History ────────────────────────────────────────────────────
function renderHistory() {
  if (!el.historyList) return;
  const search = el.searchInput ? el.searchInput.value.trim().toLowerCase() : "";
  const type = el.typeFilter ? el.typeFilter.value : "all";
  const accountFilterVal = el.accountFilter ? el.accountFilter.value : "all";
  const dateStart = el.dateRangeStart ? el.dateRangeStart.value : "";
  const dateEnd = el.dateRangeEnd ? el.dateRangeEnd.value : "";
  const minAmt = el.amountMin ? Number(el.amountMin.value) || 0 : 0;
  const maxAmt = el.amountMax ? Number(el.amountMax.value) || 0 : 0;

  const filtered = getVisibleExpenses().filter((item) => {
    const normalType = normalizeType(item.type);
    let matchesType = type === "all";
    if (type === "expense") matchesType = normalType === "debit";
    else if (type === "income") matchesType = normalType === "credit";
    else if (type === "transfer") matchesType = normalType === "transfer";
    else if (type === "adjustment") matchesType = normalType === "adjustment";

    let matchesAccount = accountFilterVal === "all";
    if (!matchesAccount) {
      matchesAccount =
        item.accountId === accountFilterVal ||
        item.fromAccountId === accountFilterVal ||
        item.toAccountId === accountFilterVal;
    }

    const matchesSearch =
      !search ||
      (item.description || "").toLowerCase().includes(search) ||
      (item.category || "").toLowerCase().includes(search) ||
      (item.reason || "").toLowerCase().includes(search);

    let matchesDate = true;
    if (dateStart && item.dateKey < dateStart) matchesDate = false;
    if (dateEnd && item.dateKey > dateEnd) matchesDate = false;

    let matchesAmount = true;
    if (minAmt > 0 && Number(item.amount) < minAmt) matchesAmount = false;
    if (maxAmt > 0 && Number(item.amount) > maxAmt) matchesAmount = false;

    return matchesType && matchesSearch && matchesAccount && matchesDate && matchesAmount;
  });

  const totalFiltered = filtered.length;
  const paginated = filtered.slice(0, historyDisplayCount);

  // History count
  const historyCount = document.querySelector("#historyCount");
  const historyEndMarker = document.querySelector("#historyEndMarker");

  if (historyCount) {
    historyCount.textContent = `Showing ${paginated.length} of ${totalFiltered} transactions`;
  }

  if (!filtered.length) {
    el.historyList.innerHTML = renderEmptyState("search", "No matching records found.");
    if (historyEndMarker) historyEndMarker.classList.add("hidden");
    return;
  }

  // Group by date
  const groups = new Map();
  for (const item of paginated) {
    const dk = item.dateKey || "Unknown";
    if (!groups.has(dk)) groups.set(dk, []);
    groups.get(dk).push(item);
  }

  let html = "";
  for (const [dateKey, items] of groups) {
    html += `<div class="date-group"><span class="date-group-label">${escapeHtml(formatDateGroup(dateKey))}</span></div>`;

    // Separate private and public items
    const publicItems = items.filter((i) => !i.isPrivate);
    const privateItems = items.filter((i) => i.isPrivate);

    html += publicItems.map((item) => renderTransactionItem(item)).join("");

    if (privateItems.length > 0) {
      if (privateUnlocked) {
        html += privateItems.map((item) => renderTransactionItem(item)).join("");
      } else {
        const total = privateItems.reduce((s, i) => s + Number(i.amount), 0);
        html += `
          <div class="private-locked-card" data-action="unlock-private">
            <div class="private-locked-card__icon">🔒</div>
            <div class="private-locked-card__info">
              <span class="private-locked-card__title">${privateItems.length} Private entr${privateItems.length === 1 ? "y" : "ies"}</span>
              <span class="private-locked-card__sub">Tap to unlock with biometrics</span>
            </div>
            <span class="private-locked-card__amount">${escapeHtml(formatMoney(total))}</span>
          </div>
        `;
      }
    }
  }

  el.historyList.innerHTML = html;
  applyStagger(el.historyList, ".history-item");
  if (historyDisplayCount < totalFiltered) {
    const loadMoreHtml = `<button type="button" class="load-more-btn" id="historyLoadMoreBtn">Load more (${totalFiltered - historyDisplayCount} remaining)</button>`;
    el.historyList.insertAdjacentHTML("beforeend", loadMoreHtml);
  }
  if (historyEndMarker) historyEndMarker.classList.toggle("hidden", historyDisplayCount < totalFiltered);
}

// ── Sync State ──────────────────────────────────────────────────────────────
function renderSyncState() {
  const pendingTx = cachedExpenses.filter(
    (item) => item.syncStatus === "pending" || item.syncStatus === "error"
  ).length;
  const pendingAcct = cachedAccounts.filter(
    (item) => item.syncStatus === "pending" || item.syncStatus === "error"
  ).length;
  const pending = pendingTx + pendingAcct;
  el.syncBadge.textContent = isSyncing ? "Syncing..." : `${pending} pending`;
  el.syncBadge.classList.toggle("pending", pending > 0);
}

// ── Cloud Sync ──────────────────────────────────────────────────────────────
function stripLocalOnlyFields(record) {
  const { syncStatus, lastSyncError, syncedAt, ...cloudRecord } = record;
  return cloudRecord;
}

function withTimeout(promise, milliseconds = 15000) {
  return Promise.race([
    promise,
    new Promise((_, reject) => setTimeout(() => reject(new Error("Sync timed out.")), milliseconds)),
  ]);
}

let _syncQueued = false;
async function syncPendingRecords() {
  if (isSyncing) {
    _syncQueued = true; // Queue a retry after current sync finishes
    return;
  }
  if (!currentUser || !navigator.onLine || !firestore) {
    await refreshUI();
    return;
  }

  isSyncing = true;
  renderSyncState();

  const pendingAccounts = await getPendingAccounts();
  for (const account of pendingAccounts) {
    try {
      const reference = doc(firestore, "users", currentUser.uid, "accounts", account.id);
      await withTimeout(setDoc(reference, stripLocalOnlyFields(account), { merge: true }));
      await markAccountSynced(account.id);
    } catch (error) {
      await markAccountSyncError(account.id, error.message);
    }
  }

  const pending = await getPendingExpenses();
  for (const expense of pending) {
    try {
      const reference = doc(firestore, "users", currentUser.uid, "transactions", expense.id);
      await withTimeout(setDoc(reference, stripLocalOnlyFields(expense), { merge: true }));
      await markExpenseSynced(expense.id);
    } catch (error) {
      await markExpenseSyncError(expense.id, error.message);
    }
  }

  isSyncing = false;
  updateLastSynced();
  await refreshUI();
  // Process any queued sync request
  if (_syncQueued) {
    _syncQueued = false;
    syncPendingRecords();
  }
}

function startCloudListener(user) {
  if (cloudUnsubscribe) cloudUnsubscribe();
  const unsubList = [];

  async function reconcileSnapshot(snapshot) {
    const localExpenses = await getAllExpenses();
    const localMap = new Map(localExpenses.map((e) => [e.id, e]));
    const incoming = [];
    for (const cloudDoc of snapshot.docs) {
      const remote = {
        id: cloudDoc.id,
        ...cloudDoc.data(),
        syncStatus: "synced",
        lastSyncError: "",
        syncedAt: new Date().toISOString(),
      };
      const local = localMap.get(remote.id);
      // Safe timestamp comparison: handle Firestore Timestamps, ISO strings, and numbers
      const remoteTs = remote.updatedAt?.toMillis?.() ?? new Date(remote.updatedAt || 0).getTime();
      const localTs = local?.updatedAt?.toMillis?.() ?? new Date(local?.updatedAt || 0).getTime();
      if (!local || local.syncStatus === "synced" || remoteTs >= localTs) {
        incoming.push(remote);
      }
    }
    if (incoming.length) {
      await bulkPutExpenses(incoming);
      await refreshUI();
    }
  }

  const txQuery = query(collection(firestore, "users", user.uid, "transactions"), orderBy("occurredAt", "desc"));
  unsubList.push(
    onSnapshot(txQuery, { includeMetadataChanges: true }, reconcileSnapshot, (error) =>
      reportError(error, "cloud-transactions-listener")
    )
  );

  const expensesQuery = query(collection(firestore, "users", user.uid, "expenses"), orderBy("occurredAt", "desc"));
  unsubList.push(
    onSnapshot(expensesQuery, { includeMetadataChanges: true }, reconcileSnapshot, (error) =>
      reportError(error, "cloud-expenses-listener")
    )
  );

  const accountsQuery = query(collection(firestore, "users", user.uid, "accounts"), orderBy("updatedAt", "desc"));
  unsubList.push(
    onSnapshot(
      accountsQuery,
      { includeMetadataChanges: true },
      async (snapshot) => {
        for (const cloudDoc of snapshot.docs) {
          const remote = {
            id: cloudDoc.id,
            ...cloudDoc.data(),
            syncStatus: "synced",
            lastSyncError: "",
            syncedAt: new Date().toISOString(),
          };
          const local = await getAccount(remote.id);
          const remoteTs = remote.updatedAt?.toMillis?.() ?? new Date(remote.updatedAt || 0).getTime();
          const localTs = local?.updatedAt?.toMillis?.() ?? new Date(local?.updatedAt || 0).getTime();
          if (!local || local.syncStatus === "synced" || remoteTs >= localTs) {
            await putAccount(remote);
          }
        }
        await refreshUI();
      },
      (error) => reportError(error, "cloud-accounts-listener")
    )
  );

  cloudUnsubscribe = () => unsubList.forEach((u) => u());
}

// ── Transaction Composer ────────────────────────────────────────────────────
function getSelectedTxType() {
  if (el.txTypeCredit && el.txTypeCredit.classList.contains("active")) return "credit";
  if (el.txTypeTransfer && el.txTypeTransfer.classList.contains("active")) return "transfer";
  return "debit";
}

function setTxType(type) {
  [el.txTypeDebit, el.txTypeCredit, el.txTypeTransfer].forEach((btn) => {
    if (btn) btn.classList.remove("active");
  });
  if (type === "debit" && el.txTypeDebit) el.txTypeDebit.classList.add("active");
  if (type === "credit" && el.txTypeCredit) el.txTypeCredit.classList.add("active");
  if (type === "transfer" && el.txTypeTransfer) el.txTypeTransfer.classList.add("active");

  if (el.txSingleAccountGroup && el.txTransferAccountGroup) {
    if (type === "transfer") {
      el.txSingleAccountGroup.classList.add("hidden");
      el.txTransferAccountGroup.classList.remove("hidden");
      if (el.txCategoryGroup) el.txCategoryGroup.classList.add("hidden");
    } else {
      el.txSingleAccountGroup.classList.remove("hidden");
      el.txTransferAccountGroup.classList.add("hidden");
      if (el.txCategoryGroup) el.txCategoryGroup.classList.remove("hidden");
    }
  }

  if (el.txIncomeMonthGroup) {
    if (type === "credit") {
      el.txIncomeMonthGroup.classList.remove("hidden");
      const monthLabel = document.getElementById("txMonthPickerLabel");
      if (monthLabel) monthLabel.textContent = "Count this income for";
      const now = new Date();
      const thisName = now.toLocaleString("default", { month: "short" });
      const nextDate = new Date(now.getFullYear(), now.getMonth() + 1, 1);
      const nextName = nextDate.toLocaleString("default", { month: "short" });
      if (el.incomeThisMonthName) el.incomeThisMonthName.textContent = thisName;
      if (el.incomeNextMonthName) el.incomeNextMonthName.textContent = nextName;
      const daysInMonth = new Date(now.getFullYear(), now.getMonth() + 1, 0).getDate();
      if (type === "credit" && now.getDate() >= daysInMonth - 4) {
        if (el.incomeNextMonth) el.incomeNextMonth.classList.add("income-pill--active");
        if (el.incomeThisMonth) el.incomeThisMonth.classList.remove("income-pill--active");
      } else {
        if (el.incomeThisMonth) el.incomeThisMonth.classList.add("income-pill--active");
        if (el.incomeNextMonth) el.incomeNextMonth.classList.remove("income-pill--active");
      }
    } else {
      el.txIncomeMonthGroup.classList.add("hidden");
    }
  }
}

let defaultAccountId = null;

async function loadDefaultAccount() {
  defaultAccountId = await getSetting("defaultAccountId");
}

function populateAccountDropdowns() {
  const activeAccounts = cachedAccounts.filter((a) => a.archived !== true);
  const buildOptions = (selectEl, includeEmpty = true) => {
    if (!selectEl) return;
    const currentVal = selectEl.value;
    selectEl.innerHTML = "";
    if (includeEmpty) {
      const opt = document.createElement("option");
      opt.value = "";
      opt.textContent = "Select account";
      selectEl.appendChild(opt);
    }
    for (const a of activeAccounts) {
      const opt = document.createElement("option");
      opt.value = a.id;
      opt.textContent = a.name;
      selectEl.appendChild(opt);
    }
    // Restore the user's current selection if it still exists
    if (currentVal && [...selectEl.options].some((o) => o.value === currentVal)) {
      selectEl.value = currentVal;
    } else if (defaultAccountId && [...selectEl.options].some((o) => o.value === defaultAccountId)) {
      selectEl.value = defaultAccountId;
    } else if (activeAccounts.length === 1) {
      selectEl.value = activeAccounts[0].id;
    }
  };

  buildOptions(el.txAccount);
  buildOptions(el.txFromAccount);
  buildOptions(el.txToAccount);

  if (el.accountFilter) {
    const currentFilter = el.accountFilter.value;
    el.accountFilter.innerHTML = '<option value="all">All Accounts</option>';
    for (const a of activeAccounts) {
      const opt = document.createElement("option");
      opt.value = a.id;
      opt.textContent = a.name;
      el.accountFilter.appendChild(opt);
    }
    if (currentFilter && [...el.accountFilter.options].some((o) => o.value === currentFilter)) {
      el.accountFilter.value = currentFilter;
    }
  }

  // Populate default account selector in settings
  const defaultSelect = document.querySelector("#defaultAccountSelect");
  if (defaultSelect) {
    const current = defaultSelect.value;
    defaultSelect.innerHTML = '<option value="">No default (ask every time)</option>';
    for (const a of activeAccounts) {
      const opt = document.createElement("option");
      opt.value = a.id;
      opt.textContent = a.name;
      defaultSelect.appendChild(opt);
    }
    if (defaultAccountId && [...defaultSelect.options].some((o) => o.value === defaultAccountId)) {
      defaultSelect.value = defaultAccountId;
    } else if (current) {
      defaultSelect.value = current;
    }
  }
}

async function handleTransactionSubmit(event) {
  event.preventDefault();
  const submitBtn = event.target?.querySelector('button[type="submit"]');
  if (submitBtn) submitBtn.disabled = true;
  const txType = getSelectedTxType();
  const amount = Number(el.txAmount.value);
  const description = el.txDescription.value.trim();
  const category = el.txCategory ? el.txCategory.value : "Other";
  const dateKey = el.txDate.value || localDateKey();
  const repeat = el.txRepeat ? el.txRepeat.value : "none";
  const now = new Date().toISOString();

  const amountGroup = document.getElementById("txAmountGroup");
  const amountErr = document.getElementById("txAmountError");
  const descField = document.getElementById("txDescriptionField");
  const descErr = document.getElementById("txDescriptionError");
  const acctGroup = document.getElementById("txSingleAccountGroup");
  const acctErr = document.getElementById("txAccountError");
  const fromField = document.getElementById("txFromAccountField");
  const fromErr = document.getElementById("txFromAccountError");
  const toField = document.getElementById("txToAccountField");
  const toErr = document.getElementById("txToAccountError");

  clearFieldError(amountGroup, amountErr);
  clearFieldError(descField, descErr);
  clearFieldError(acctGroup, acctErr);
  clearFieldError(fromField, fromErr);
  clearFieldError(toField, toErr);
  showMessage(el.composerMessage, "");

  let hasError = false;
  if (!amount || amount <= 0) {
    setFieldError(amountGroup, amountErr, "Amount must be greater than zero.");
    hasError = true;
  }
  if (!description) {
    setFieldError(descField, descErr, "Please enter a description.");
    hasError = true;
  }

  let transaction;

  if (txType === "transfer") {
    const fromId = el.txFromAccount.value;
    const toId = el.txToAccount.value;
    if (!fromId) {
      setFieldError(fromField, fromErr, "Select source account.");
      hasError = true;
    }
    if (!toId) {
      setFieldError(toField, toErr, "Select destination account.");
      hasError = true;
    }
    if (hasError) { if (submitBtn) submitBtn.disabled = false; return; }
    if (fromId === toId) {
      setFieldError(toField, toErr, "Source and destination cannot be the same.");
      if (submitBtn) submitBtn.disabled = false;
      return;
    }

    const fromBalance = getAccountBalance(fromId);
    if (amount > fromBalance) {
      const ok = await showConfirm(
        "Insufficient Balance",
        `Current balance: ${formatMoney(fromBalance)}. After: ${formatMoney(fromBalance - amount)}. Continue?`
      );
      if (!ok) { if (submitBtn) submitBtn.disabled = false; return; }
    }

    transaction = {
      id: crypto.randomUUID(),
      type: "transfer",
      amount,
      accountId: null,
      fromAccountId: fromId,
      toAccountId: toId,
      category: "Transfer",
      description,
      dateKey,
      occurredAt: `${dateKey}T${new Date().toISOString().slice(11, 23)}Z`,
      createdAt: now,
      updatedAt: now,
      deleted: false,
      syncStatus: "pending",
      lastSyncError: "",
    };
    lastSelectedAccountId = fromId;
  } else {
    const accountId = el.txAccount.value;
    if (!accountId) {
      setFieldError(acctGroup, acctErr, "Please select an account.");
      hasError = true;
    }
    if (hasError) { if (submitBtn) submitBtn.disabled = false; return; }

    if (txType === "debit") {
      const currentBalance = getAccountBalance(accountId);
      if (amount > currentBalance) {
        const ok = await showConfirm(
          "Insufficient Balance",
          `Current: ${formatMoney(currentBalance)}. After: ${formatMoney(currentBalance - amount)}. Continue?`
        );
        if (!ok) { if (submitBtn) submitBtn.disabled = false; return; }
      }
    }

    const forNextMonth = txType === "credit" && el.incomeNextMonth && el.incomeNextMonth.classList.contains("income-pill--active");

    transaction = {
      id: crypto.randomUUID(),
      type: txType,
      amount,
      accountId,
      fromAccountId: txType === "debit" ? accountId : null,
      toAccountId: txType === "credit" ? accountId : null,
      category,
      description,
      dateKey,
      occurredAt: `${dateKey}T${new Date().toISOString().slice(11, 23)}Z`,
      createdAt: now,
      updatedAt: now,
      deleted: false,
      syncStatus: "pending",
      lastSyncError: "",
      ...(forNextMonth ? { forNextMonth: true } : {}),
    };
    lastSelectedAccountId = accountId;
  }

  try {
    await putExpense(transaction);
    logAudit("expense", transaction.id, "create", null, transaction);

    // Handle recurring
    if (repeat !== "none") {
      const recurring = {
        id: crypto.randomUUID(),
        templateTransaction: { ...transaction, id: null },
        frequency: repeat,
        nextOccurrence: calculateNextOccurrence(dateKey, repeat),
        active: true,
        createdAt: now,
      };
      await putRecurring(recurring);
      transaction.recurringId = recurring.id;
      await putExpense(transaction);
    }

    // Reset form
    el.txAmount.value = "";
    el.txDescription.value = "";
    if (el.txCategory) el.txCategory.value = "Other";
    el.txDate.value = localDateKey();
    if (el.txRepeat) el.txRepeat.value = "none";
    showMessage(el.composerMessage, "");

    await refreshUI();
    notifyBalanceChange(txType);
    showSuccessAnimation(document.querySelector(".tx-form-card"));

    // Smart positive post-entry message (form submit)
    const todayEntriesForm = cachedExpenses.filter((e) => !e.deleted && e.dateKey === localDateKey());
    const monthKeyForm = currentMonthKey();
    const monthSpentForm = cachedExpenses
      .filter((e) => !e.deleted && normalizeType(e.type) === "debit" && String(e.dateKey).startsWith(monthKeyForm))
      .reduce((s, e) => s + (Number(e.amount) || 0), 0);
    const totalBudgetForm = (cachedBudgets || []).reduce((s, b) => s + Number(b.amount || 0), 0);
    const { streak: streakForm } = calculateStreak(cachedExpenses || []);
    const postMsgForm = getPostEntryMessage({
      type: txType,
      amount,
      category,
      todayCount: todayEntriesForm.length,
      monthSpent: monthSpentForm,
      monthBudget: totalBudgetForm,
      streak: streakForm,
    });
    showToast(postMsgForm.message, postMsgForm.type);
    syncPendingRecords();
  } catch (err) {
    reportError(err, "handleTransactionSubmit");
    showToast("Failed to save transaction. Please try again.", "error");
  } finally {
    if (submitBtn) submitBtn.disabled = false;
  }
}

// ── Quick Add ───────────────────────────────────────────────────────────────
async function handleQuickAdd() {
  const text = el.quickAddInput.value.trim();
  if (!text) {
    showToast("Type something like: Lunch 150 UPI", "warning");
    return;
  }

  const parsed = parseExpense(text);
  if (!parsed.valid) {
    showToast(parsed.error, "error");
    return;
  }

  const activeAccounts = cachedAccounts.filter((a) => a.archived !== true);
  const accountId = defaultAccountId || (activeAccounts.length ? activeAccounts[0].id : null);
  if (!accountId) {
    showToast("Create an account first.", "warning");
    return;
  }

  const now = new Date().toISOString();
  const txType = parsed.type === "income" ? "credit" : "debit";

  const transaction = {
    id: crypto.randomUUID(),
    type: txType,
    amount: parsed.amount,
    accountId,
    fromAccountId: txType === "debit" ? accountId : null,
    toAccountId: txType === "credit" ? accountId : null,
    category: parsed.category,
    description: parsed.description,
    isPrivate: parsed.isPrivate || false,
    dateKey: parsed.dateKey,
    occurredAt: parsed.occurredAt,
    createdAt: now,
    updatedAt: now,
    deleted: false,
    syncStatus: "pending",
    lastSyncError: "",
  };

  if (txType === "credit") {
    const now2 = new Date();
    const daysInMo = new Date(now2.getFullYear(), now2.getMonth() + 1, 0).getDate();
    if (now2.getDate() >= daysInMo - 4) {
      const useNext = await showConfirm("Income for Next Month?", `Count ${formatMoney(parsed.amount)} for next month's budget?`);
      if (useNext) transaction.forNextMonth = true;
    }
  }

  await putExpense(transaction);
  logAudit("expense", transaction.id, "create", null, transaction);
  lastSelectedAccountId = accountId;
  el.quickAddInput.value = "";
  await refreshUI();
  haptic("success");
  showSuccessAnimation(document.querySelector(".add-panel"));

  // Smart positive post-entry message
  const todayEntries = cachedExpenses.filter((e) => !e.deleted && e.dateKey === localDateKey());
  const monthKey = currentMonthKey();
  const monthSpent = cachedExpenses
    .filter((e) => !e.deleted && normalizeType(e.type) === "debit" && String(e.dateKey).startsWith(monthKey))
    .reduce((s, e) => s + (Number(e.amount) || 0), 0);
  const totalBudget = (cachedBudgets || []).reduce((s, b) => s + Number(b.amount || 0), 0);
  const { streak } = calculateStreak(cachedExpenses || []);
  const privacyNote = parsed.isPrivate ? " 🔒" : "";
  const postMsg = getPostEntryMessage({
    type: txType,
    amount: parsed.amount,
    category: parsed.category,
    todayCount: todayEntries.length,
    monthSpent,
    monthBudget: totalBudget,
    streak,
  });
  showToast(`${postMsg.message}${privacyNote}`, postMsg.type);
  syncPendingRecords();
}

// ── Recurring Transactions ──────────────────────────────────────────────────
function calculateNextOccurrence(fromDate, frequency) {
  const date = new Date(fromDate + "T00:00:00");
  switch (frequency) {
    case "daily":
      date.setDate(date.getDate() + 1);
      break;
    case "weekly":
      date.setDate(date.getDate() + 7);
      break;
    case "monthly":
      date.setMonth(date.getMonth() + 1);
      break;
    case "yearly":
      date.setFullYear(date.getFullYear() + 1);
      break;
  }
  return localDateKey(date);
}

let _processingRecurring = false;
async function processRecurringTransactions() {
  if (_processingRecurring) return;
  _processingRecurring = true;
  try {
  const active = await getActiveRecurring();
  const today = localDateKey();
  const now = new Date().toISOString();

  const MAX_CATCHUP = 30; // Safety limit: max transactions to auto-generate per recurring item
  for (const rec of active) {
    let next = rec.nextOccurrence;
    let generated = 0;
    while (next && next <= today && generated < MAX_CATCHUP) {
      const tx = {
        ...rec.templateTransaction,
        id: crypto.randomUUID(),
        dateKey: next,
        occurredAt: `${next}T08:00:00.000Z`,
        createdAt: now,
        updatedAt: now,
        syncStatus: "pending",
        lastSyncError: "",
        recurringId: rec.id,
      };
      await putExpense(tx);
      next = calculateNextOccurrence(next, rec.frequency);
      generated++;
    }
    if (generated >= MAX_CATCHUP && next && next <= today) {
      // Skip remaining past dates to prevent runaway generation
      while (next && next <= today) {
        next = calculateNextOccurrence(next, rec.frequency);
      }
      console.warn(`[Recurring] Capped catch-up at ${MAX_CATCHUP} for "${rec.templateTransaction?.description || rec.id}"`);
    }
    if (next !== rec.nextOccurrence) {
      await putRecurring({ ...rec, nextOccurrence: next });
    }
  }
  } finally {
    _processingRecurring = false;
  }
}

// ── Edit/Delete Transactions ────────────────────────────────────────────────
async function editExpense(id) {
  const existing = await getExpense(id);
  if (!existing) return;
  if (normalizeType(existing.type) === "adjustment") {
    openEditAdjustmentModal(existing);
    return;
  }
  openEditTransactionModal(existing);
}

function openEditTransactionModal(tx) {
  const modal = document.querySelector("#editTransactionModal");
  if (!modal) return;
  const type = normalizeType(tx.type);
  modal.dataset.editingId = tx.id;

  const editType = modal.querySelector("#editTxType");
  const editAccount = modal.querySelector("#editTxAccount");
  const editFromAccount = modal.querySelector("#editTxFromAccount");
  const editToAccount = modal.querySelector("#editTxToAccount");
  const editAmount = modal.querySelector("#editTxAmount");
  const editDesc = modal.querySelector("#editTxDescription");
  const editCategory = modal.querySelector("#editTxCategory");
  const editDate = modal.querySelector("#editTxDate");
  const singleGroup = modal.querySelector("#editTxSingleAccountGroup");
  const transferGroup = modal.querySelector("#editTxTransferAccountGroup");
  const categoryGroup = modal.querySelector("#editTxCategoryGroup");

  if (editType) editType.value = type;
  const activeAccounts = cachedAccounts.filter((a) => a.archived !== true);
  [editAccount, editFromAccount, editToAccount].forEach((sel) => {
    if (!sel) return;
    sel.innerHTML = '<option value="">Select account</option>';
    for (const a of activeAccounts) {
      const opt = document.createElement("option");
      opt.value = a.id;
      opt.textContent = a.name;
      sel.appendChild(opt);
    }
  });

  if (type === "transfer") {
    if (singleGroup) singleGroup.classList.add("hidden");
    if (transferGroup) transferGroup.classList.remove("hidden");
    if (categoryGroup) categoryGroup.classList.add("hidden");
    if (editFromAccount) editFromAccount.value = tx.fromAccountId || "";
    if (editToAccount) editToAccount.value = tx.toAccountId || "";
  } else {
    if (singleGroup) singleGroup.classList.remove("hidden");
    if (transferGroup) transferGroup.classList.add("hidden");
    if (categoryGroup) categoryGroup.classList.remove("hidden");
    if (editAccount) editAccount.value = tx.accountId || "";
  }

  if (editAmount) editAmount.value = tx.amount || "";
  if (editDesc) editDesc.value = tx.description || "";
  if (editCategory) editCategory.value = tx.category || "Other";
  if (editDate) editDate.value = tx.dateKey || localDateKey();

  const monthGroup = modal.querySelector("#editTxMonthGroup");
  const monthPicker = modal.querySelector("#editTxMonthPicker");
  if (monthGroup && monthPicker) {
    if (type === "credit") {
      monthGroup.classList.remove("hidden");
      monthPicker.value = tx.forNextMonth ? "next" : "this";
    } else {
      monthGroup.classList.add("hidden");
    }
  }

  if (editType) {
    editType.onchange = () => {
      const newType = editType.value;
      if (newType === "transfer") {
        if (singleGroup) singleGroup.classList.add("hidden");
        if (transferGroup) transferGroup.classList.remove("hidden");
        if (categoryGroup) categoryGroup.classList.add("hidden");
        if (monthGroup) monthGroup.classList.add("hidden");
      } else {
        if (singleGroup) singleGroup.classList.remove("hidden");
        if (transferGroup) transferGroup.classList.add("hidden");
        if (categoryGroup) categoryGroup.classList.remove("hidden");
        if (monthGroup) monthGroup.classList[newType === "credit" ? "remove" : "add"]("hidden");
      }
    };
  }
  openModal(modal);
}

async function saveEditedTransaction() {
  const modal = document.querySelector("#editTransactionModal");
  if (!modal) return;
  const id = modal.dataset.editingId;
  const existing = await getExpense(id);
  if (!existing) return;

  const editType = modal.querySelector("#editTxType");
  const editAccount = modal.querySelector("#editTxAccount");
  const editFromAccount = modal.querySelector("#editTxFromAccount");
  const editToAccount = modal.querySelector("#editTxToAccount");
  const editAmount = modal.querySelector("#editTxAmount");
  const editDesc = modal.querySelector("#editTxDescription");
  const editCategory = modal.querySelector("#editTxCategory");
  const editDate = modal.querySelector("#editTxDate");
  const editMsg = modal.querySelector("#editTxMessage");
  const saveBtn = document.querySelector("#saveEditTxBtn");

  const type = editType ? editType.value : normalizeType(existing.type);
  const amount = Number(editAmount.value);
  const description = editDesc.value.trim();
  const category = editCategory ? editCategory.value : existing.category;
  const dateKey = editDate ? editDate.value : existing.dateKey;

  if (!amount || amount <= 0) {
    showMessage(editMsg, "Amount must be greater than zero.", true);
    return;
  }
  if (!description) {
    showMessage(editMsg, "Description is required.", true);
    return;
  }

  const now = new Date().toISOString();
  let updated;

  if (type === "transfer") {
    const fromId = editFromAccount ? editFromAccount.value : "";
    const toId = editToAccount ? editToAccount.value : "";
    if (!fromId || !toId) {
      showMessage(editMsg, "Both accounts are required.", true);
      return;
    }
    if (fromId === toId) {
      showMessage(editMsg, "Source and destination cannot be the same.", true);
      return;
    }
    updated = {
      ...existing,
      type: "transfer",
      amount,
      accountId: null,
      fromAccountId: fromId,
      toAccountId: toId,
      category: "Transfer",
      description,
      dateKey,
      occurredAt: `${dateKey}T${new Date().toISOString().slice(11, 23)}Z`,
      updatedAt: now,
      syncStatus: "pending",
      lastSyncError: "",
    };
  } else {
    const accountId = editAccount ? editAccount.value : "";
    if (!accountId) {
      showMessage(editMsg, "Please select an account.", true);
      return;
    }
    const editMonthPicker = modal.querySelector("#editTxMonthPicker");
    const forNextMonth = type === "credit" && editMonthPicker ? editMonthPicker.value === "next" : false;
    updated = {
      ...existing,
      type,
      amount,
      accountId,
      fromAccountId: type === "debit" ? accountId : null,
      toAccountId: type === "credit" ? accountId : null,
      category,
      description,
      dateKey,
      forNextMonth,
      occurredAt: `${dateKey}T${new Date().toISOString().slice(11, 23)}Z`,
      updatedAt: now,
      syncStatus: "pending",
      lastSyncError: "",
    };
  }

  if (saveBtn) saveBtn.disabled = true;
  try {
    await putExpense(updated);
    logAudit("expense", updated.id, "update", existing, updated);
    closeModal(modal);
    await refreshUI();
    if (activityViewAccountId) {
      renderAccountActivity(activityViewAccountId);
      const balance = getAccountBalance(activityViewAccountId);
      el.accountActivityBalance.textContent = formatMoney(balance);
      openModal(el.accountActivityModal);
    }
    syncPendingRecords();
    showToast("Transaction updated.", "success");
  } catch (err) {
    showToast("Failed to save changes. Please try again.", "error");
    reportError(err);
  } finally {
    if (saveBtn) saveBtn.disabled = false;
  }
}

async function deleteExpense(id) {
  const existing = await getExpense(id);
  if (!existing) return false;
  const confirmed = await showConfirm("Delete Transaction", `Delete "${existing.description || "this transaction"}"?`);
  if (!confirmed) return false;

  try {
    await putExpense({
      ...existing,
      deleted: true,
      updatedAt: new Date().toISOString(),
      syncStatus: "pending",
      lastSyncError: "",
    });
    logAudit("expense", id, "delete", existing, null);
    await refreshUI();
    syncPendingRecords();
    return true;
  } catch (err) {
    showToast("Failed to delete transaction. Please try again.", "error");
    return false;
  }
}

// ── Accounts Rendering ──────────────────────────────────────────────────────
function renderAccounts() {
  if (!el.accountsList) return;
  const TYPE_LABELS = {
    cash: "Cash",
    bank: "Bank Account",
    savings: "Savings",
    credit: "Credit Card",
    wallet: "Wallet",
    other: "Other",
  };

  const TYPE_EMOJIS = {
    cash: "💵", bank: "🏦", savings: "🐷", credit: "💳", wallet: "👛", other: "📋",
  };
  const TYPE_COLORS = {
    cash: "#22c55e", bank: "#3b82f6", savings: "#f59e0b", credit: "#ef4444", wallet: "#8b5cf6", other: "#64748b",
  };

  const renderCard = (account) => {
    const balance = getAccountBalance(account.id);
    const syncLabel =
      account.syncStatus === "synced" ? "Synced" : account.syncStatus === "error" ? "Sync failed" : "Pending";
    const typeLabel = TYPE_LABELS[account.type] || account.type || "";
    const balanceClass = balance < 0 ? "negative-balance" : "";
    const emoji = account.emoji || TYPE_EMOJIS[account.type] || "📋";
    const color = account.color || TYPE_COLORS[account.type] || "#64748b";
    return `
      <article class="account-card${account.archived ? " archived" : ""}" data-account-id="${escapeHtml(account.id)}" style="--acct-color: ${color}">
        <div class="account-card-header">
          <span class="account-card__emoji" aria-hidden="true">${emoji}</span>
          <div class="account-card-title">
            <strong class="account-name">${escapeHtml(account.name)}</strong>
            ${account.alias ? `<span class="account-alias">${escapeHtml(account.alias)}</span>` : ""}
          </div>
          <div class="account-card-badges">
            <span class="account-type-badge">${escapeHtml(typeLabel)}</span>
            <span class="sync-${escapeHtml(account.syncStatus)} account-sync-badge">${escapeHtml(syncLabel)}</span>
          </div>
        </div>
        <div class="account-balance ${balanceClass}">
          <span class="balance-label">Current Balance</span>
          <div class="account-balance__row">
            <strong class="balance-amount">${escapeHtml(formatMoney(balance))}</strong>
          </div>
        </div>
        <div class="account-card-actions">
          <button class="small-btn" data-action="view-activity">Activity</button>
          <button class="small-btn" data-action="edit-account">Edit</button>
          <button class="small-btn primary-btn" data-action="edit-balance">Edit Balance</button>
        </div>
      </article>
    `;
  };

  const active = cachedAccounts.filter((a) => !a.archived);
  const archived = cachedAccounts.filter((a) => a.archived);

  // Net Worth card
  const netWorthValue = document.querySelector("#netWorthValue");
  const netWorthAccounts = document.querySelector("#netWorthAccounts");
  if (netWorthValue) {
    const totalBalance = active.reduce((sum, a) => sum + getAccountBalance(a.id), 0);
    netWorthValue.textContent = formatMoney(totalBalance);
    if (netWorthAccounts)
      netWorthAccounts.textContent = `across ${active.length} account${active.length !== 1 ? "s" : ""}`;
  }

  if (!cachedAccounts.length) {
    el.accountsList.innerHTML = renderEmptyState(
      "accounts",
      "No accounts yet. Tap <strong>Add Account</strong> to start tracking.",
      { allowHtml: true }
    );
    return;
  }

  let html = active.map(renderCard).join("");
  if (archived.length) {
    html += `<details class="archived-accounts"><summary>${archived.length} archived account${archived.length > 1 ? "s" : ""}</summary><div class="accounts-grid archived-grid">${archived.map(renderCard).join("")}</div></details>`;
  }
  el.accountsList.innerHTML = html;
  applyStagger(el.accountsList, ".account-card");
}

// ── Adjustments Summary ─────────────────────────────────────────────────────
function renderAdjustmentsSummary() {
  if (!el.adjustmentsSummary) return;
  const adjustments = cachedExpenses.filter((t) => normalizeType(t.type) === "adjustment" && !t.deleted);
  if (!adjustments.length) {
    el.adjustmentsSummary.classList.add("hidden");
    return;
  }
  el.adjustmentsSummary.classList.remove("hidden");

  let totalPositive = 0,
    totalNegative = 0,
    positiveCount = 0,
    negativeCount = 0;
  for (const adj of adjustments) {
    const effect = Number(adj.balanceEffect || 0);
    if (effect > 0) {
      totalPositive += effect;
      positiveCount++;
    } else if (effect < 0) {
      totalNegative += Math.abs(effect);
      negativeCount++;
    }
  }

  el.adjustmentsSummaryContent.innerHTML = `
    <div class="adj-stats">
      <div class="adj-stat"><span>Positive (${positiveCount})</span><strong class="income">+${escapeHtml(formatMoney(totalPositive))}</strong></div>
      <div class="adj-stat"><span>Negative (${negativeCount})</span><strong class="expense">-${escapeHtml(formatMoney(totalNegative))}</strong></div>
      <div class="adj-stat"><span>Total</span><strong>${adjustments.length}</strong></div>
    </div>
  `;
}

// ── Modal Helpers ───────────────────────────────────────────────────────────
function openModal(modalEl) {
  withViewTransition(() => {
    modalEl.classList.remove("hidden");
    document.body.classList.add("modal-open");
    if (modalEl === el.accountActivityModal) {
      document.body.classList.add("account-activity-open");
      history.pushState({ accountActivity: true }, "");
    }
  });
  trapFocus(modalEl);
}

function trapFocus(modal) {
  const focusable = modal.querySelectorAll('button, [href], input, select, textarea, [tabindex]:not([tabindex="-1"])');
  if (!focusable.length) return;
  const first = focusable[0];
  const last = focusable[focusable.length - 1];
  first.focus();

  modal._trapHandler = (e) => {
    if (e.key !== "Tab") return;
    if (e.shiftKey) {
      if (document.activeElement === first) {
        e.preventDefault();
        last.focus();
      }
    } else {
      if (document.activeElement === last) {
        e.preventDefault();
        first.focus();
      }
    }
  };
  modal.addEventListener("keydown", modal._trapHandler);
}

let closingFromPopstate = false;

function closeModal(modalEl) {
  if (modalEl._trapHandler) {
    modalEl.removeEventListener("keydown", modalEl._trapHandler);
    modalEl._trapHandler = null;
  }
  modalEl.classList.add("hidden");
  document.body.classList.remove("modal-open");
  if (modalEl === el.accountActivityModal) {
    document.body.classList.remove("account-activity-open");
    if (!closingFromPopstate) history.back();
  }
}

// ── Account Modal ───────────────────────────────────────────────────────────
function openAddAccountModal() {
  editingAccountId = null;
  el.accountModalTitle.textContent = "Add Account";
  el.accountNameInput.value = "";
  el.accountTypeInput.value = "cash";
  el.accountOpeningBalance.value = "0";
  el.accountOpeningDate.value = localDateKey();
  el.accountAlias.value = "";
  const emojiIn = document.getElementById("accountEmoji");
  const colorIn = document.getElementById("accountColor");
  if (emojiIn) emojiIn.value = "";
  if (colorIn) colorIn.value = "#0d9488";
  el.accountArchivedField.style.display = "none";
  el.editOpeningBalanceBtn.style.display = "none";
  showMessage(el.accountModalMessage, "");
  openModal(el.accountModal);
  el.accountNameInput.focus();
}

function openEditAccountModal(accountId) {
  const account = cachedAccounts.find((a) => a.id === accountId);
  if (!account) return;
  editingAccountId = accountId;
  el.accountModalTitle.textContent = "Edit Account";
  el.accountNameInput.value = account.name || "";
  el.accountTypeInput.value = account.type || "cash";
  el.accountOpeningBalance.value = String(account.openingBalance ?? 0);
  el.accountOpeningDate.value = account.openingDate || localDateKey();
  el.accountAlias.value = account.alias || "";
  const emojiIn = document.getElementById("accountEmoji");
  const colorIn = document.getElementById("accountColor");
  if (emojiIn) emojiIn.value = account.emoji || "";
  if (colorIn) colorIn.value = account.color || "#0d9488";
  el.accountArchivedField.style.display = "flex";
  el.accountArchivedCheck.checked = !!account.archived;
  el.editOpeningBalanceBtn.style.display = "inline-flex";
  showMessage(el.accountModalMessage, "");
  openModal(el.accountModal);
  el.accountNameInput.focus();
}

async function saveAccount() {
  const name = el.accountNameInput.value.trim();
  const nameField = el.accountNameInput.closest(".form-field");
  const nameErr = document.getElementById("accountNameError");
  clearFieldError(nameField, nameErr);
  showMessage(el.accountModalMessage, "");
  if (!name) {
    setFieldError(nameField, nameErr, "Account name is required.");
    return;
  }

  try {
    const now = new Date().toISOString();
    const oldAccount = editingAccountId ? cachedAccounts.find((a) => a.id === editingAccountId) : null;
    const emojiInput = document.getElementById("accountEmoji");
    const colorInput = document.getElementById("accountColor");
    const account = {
      id: editingAccountId || crypto.randomUUID(),
      name,
      type: el.accountTypeInput.value,
      openingBalance: Number(el.accountOpeningBalance.value || 0),
      openingDate: el.accountOpeningDate.value || localDateKey(),
      alias: el.accountAlias.value.trim(),
      emoji: emojiInput ? emojiInput.value.trim() : (oldAccount?.emoji || ""),
      color: colorInput ? colorInput.value : (oldAccount?.color || ""),
      archived: editingAccountId ? el.accountArchivedCheck.checked : false,
      createdAt: oldAccount?.createdAt || now,
      updatedAt: now,
      syncStatus: "pending",
      lastSyncError: "",
    };

    await putAccount(account);
    logAudit("account", account.id, editingAccountId ? "update" : "create", oldAccount, account);
    closeModal(el.accountModal);
    await refreshUI();
    syncPendingRecords();
    showToast(`Account "${name}" ${editingAccountId ? "updated" : "created"}.`, "success");

    // Close onboarding if active
    if (el.onboardingOverlay && !el.onboardingOverlay.classList.contains("hidden")) {
      showOnboardingStep(3);
    }
  } catch (err) {
    showToast("Failed to save account. Please try again.", "error");
  }
}

// ── Edit Balance Modal ──────────────────────────────────────────────────────
function openEditBalanceModal(accountId) {
  const account = cachedAccounts.find((a) => a.id === accountId);
  if (!account) return;
  editingAdjustmentId = null;
  adjustmentTargetAccountId = accountId;
  const balance = getAccountBalance(accountId);
  el.editBalanceAccountName.textContent = account.name;
  el.editBalanceCurrentAmt.textContent = formatMoney(balance);
  el.editBalanceActual.value = balance.toFixed(2);
  el.editBalanceReason.value = "";
  el.editBalanceDate.value = localDateKey();
  showMessage(el.editBalanceMessage, "");
  openModal(el.editBalanceModal);
  el.editBalanceActual.select();
}

function openEditAdjustmentModal(adjustment) {
  const account = cachedAccounts.find((a) => a.id === adjustment.accountId);
  if (!account) return;
  editingAdjustmentId = adjustment.id;
  adjustmentTargetAccountId = adjustment.accountId;
  el.editBalanceAccountName.textContent = account.name;
  el.editBalanceCurrentAmt.textContent = formatMoney(adjustment.previousBalance);
  el.editBalanceActual.value = String(adjustment.actualBalance ?? "");
  el.editBalanceReason.value = adjustment.reason || "";
  el.editBalanceDate.value = adjustment.dateKey || localDateKey();
  showMessage(el.editBalanceMessage, "");
  openModal(el.editBalanceModal);
  el.editBalanceActual.select();
}

async function saveBalanceAdjustment() {
  const actualStr = el.editBalanceActual.value.trim();
  if (actualStr === "" || !Number.isFinite(Number(actualStr))) {
    showMessage(el.editBalanceMessage, "Enter a valid amount.", true);
    return;
  }

  const actualBalance = Number(actualStr);
  const accountId = adjustmentTargetAccountId;
  const account = cachedAccounts.find((a) => a.id === accountId);
  if (!account) return;

  try {
    let previousBalance;
    if (editingAdjustmentId) {
      const existing = await getExpense(editingAdjustmentId);
      previousBalance = existing ? Number(existing.previousBalance || 0) : getAccountBalance(accountId);
    } else {
      previousBalance = getAccountBalance(accountId);
    }

    const balanceEffect = actualBalance - previousBalance;
    if (balanceEffect === 0) {
      showMessage(el.editBalanceMessage, "No adjustment needed.", true);
      return;
    }

    const reason = el.editBalanceReason.value.trim();
    const dateKey = el.editBalanceDate.value || localDateKey();
    const now = new Date().toISOString();
    let createdAt = now;
    if (editingAdjustmentId) {
      const existing = await getExpense(editingAdjustmentId);
      createdAt = existing?.createdAt || now;
    }

    const adjustment = {
      id: editingAdjustmentId || crypto.randomUUID(),
      type: "adjustment",
      adjustmentType: balanceEffect > 0 ? "positive" : "negative",
      amount: Math.abs(balanceEffect),
      accountId,
      fromAccountId: null,
      toAccountId: null,
      previousBalance,
      actualBalance,
      balanceEffect,
      description: "Balance correction",
      reason,
      category: "Adjustment",
      dateKey,
      occurredAt: `${dateKey}T00:00:00.000Z`,
      createdAt,
      updatedAt: now,
      deleted: false,
      syncStatus: "pending",
      lastSyncError: "",
    };

    await putExpense(adjustment);
    logAudit("expense", adjustment.id, editingAdjustmentId ? "update" : "create", null, adjustment);
    closeModal(el.editBalanceModal);
    await refreshUI();
    syncPendingRecords();
    showToast(`Balance adjusted for ${account.name}.`);
  } catch (err) {
    showToast("Failed to save balance adjustment. Please try again.", "error");
  }
}

// ── Edit Opening Balance ────────────────────────────────────────────────────
async function openEditOpeningBalanceModal(accountId) {
  const account = cachedAccounts.find((a) => a.id === accountId);
  if (!account) return;
  adjustmentTargetAccountId = accountId;
  el.editOpeningAccountName.textContent = account.name;
  el.editOpeningCurrentAmt.textContent = formatMoney(account.openingBalance || 0);
  el.editOpeningNewBalance.value = String(account.openingBalance || 0);
  showMessage(el.editOpeningMessage, "");
  const hasTx = cachedExpenses.some(
    (t) => (t.accountId === accountId || t.fromAccountId === accountId || t.toAccountId === accountId) && !t.deleted
  );
  el.editOpeningWarning.classList.toggle("hidden", !hasTx);
  openModal(el.editOpeningBalanceModal);
  el.editOpeningNewBalance.select();
}

async function saveOpeningBalance() {
  const newBalStr = el.editOpeningNewBalance.value.trim();
  if (newBalStr === "" || !Number.isFinite(Number(newBalStr))) {
    showMessage(el.editOpeningMessage, "Enter a valid balance.", true);
    return;
  }

  const accountId = adjustmentTargetAccountId;
  const account = cachedAccounts.find((a) => a.id === accountId);
  if (!account) return;
  const newBalance = Number(newBalStr);
  const now = new Date().toISOString();

  try {
    await putAccount({
      ...account,
      openingBalance: newBalance,
      updatedAt: now,
      syncStatus: "pending",
      lastSyncError: "",
    });
    closeModal(el.editOpeningBalanceModal);
    await refreshUI();
    syncPendingRecords();
    showToast(`Opening balance updated to ${formatMoney(newBalance)}.`);
  } catch (error) {
    reportError(error, "saveOpeningBalance");
    showToast("Failed to update balance. Please try again.", "error");
  }
}

// ── Account Activity ────────────────────────────────────────────────────────
let chatForceType = null;

function openAccountActivityModal(accountId) {
  const account = cachedAccounts.find((a) => a.id === accountId);
  if (!account) return;
  activityViewAccountId = accountId;
  chatForceType = null;
  updateChatTypeIndicator();

  const balance = getAccountBalance(accountId);
  el.accountActivityTitle.textContent = account.name;
  el.accountActivityBalance.textContent = formatMoney(balance);

  const avatar = document.querySelector("#chatAccountAvatar");
  if (avatar) avatar.textContent = account.name.charAt(0).toUpperCase();

  openModal(el.accountActivityModal);
  renderAccountActivity(accountId);

  // Scroll to latest message after modal transition completes (like WhatsApp)
  setTimeout(() => {
    if (el.accountActivityList) {
      el.accountActivityList.scrollTop = el.accountActivityList.scrollHeight;
    }
    const chatInput = document.querySelector("#chatInput");
    if (chatInput) chatInput.focus();
  }, 150);
}

function renderAccountActivity(accountId) {
  if (!el.accountActivityList) return;
  const account = cachedAccounts.find((a) => a.id === accountId);
  const transactions = cachedExpenses
    .filter(
      (t) => !t.deleted && (t.accountId === accountId || t.fromAccountId === accountId || t.toAccountId === accountId)
    )
    .sort((a, b) => String(a.occurredAt).localeCompare(String(b.occurredAt)));

  if (!transactions.length) {
    el.accountActivityList.innerHTML = `
      <div class="chat-empty">
        <svg xmlns="http://www.w3.org/2000/svg" width="48" height="48" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.5"><path d="M21 15a2 2 0 0 1-2 2H7l-4 4V5a2 2 0 0 1 2-2h14a2 2 0 0 1 2 2z"/></svg>
        <p>No transactions yet.<br/>Type below to add one!</p>
      </div>
    `;
    return;
  }

  const balanceMap = calculateBalanceAfterEachTransaction(account, cachedExpenses);

  // Group transactions by date
  const dayGroups = [];
  let currentGroup = null;
  for (const item of transactions) {
    if (!currentGroup || item.dateKey !== currentGroup.dateKey) {
      currentGroup = { dateKey: item.dateKey, items: [], debit: 0, credit: 0 };
      dayGroups.push(currentGroup);
    }
    currentGroup.items.push(item);
    const t = normalizeType(item.type);
    if (t === "debit") currentGroup.debit += Number(item.amount);
    else if (t === "credit") currentGroup.credit += Number(item.amount);
  }

  let html = "";

  for (const group of dayGroups) {
    html += `<div class="chat-date-divider"><span>${escapeHtml(formatDateGroup(group.dateKey))}</span></div>`;

    for (const item of group.items) {
      const type = normalizeType(item.type);
      const balanceAfter = balanceMap.get(item.id);
      const balanceStr = balanceAfter != null ? formatMoney(balanceAfter) : "";

      if (type === "adjustment") {
        const effect = Number(item.balanceEffect || 0);
        html += `
          <div class="chat-bubble chat-bubble--adjustment">
            Balance corrected ${effect >= 0 ? "+" : ""}${escapeHtml(formatMoney(effect))}
            ${item.reason ? ` &mdash; ${escapeHtml(item.reason)}` : ""}
          </div>
        `;
        continue;
      }

      if (type === "transfer") {
        const fromName = getAccountName(item.fromAccountId);
        const toName = getAccountName(item.toAccountId);
        const direction = item.fromAccountId === accountId ? "out" : "in";
        html += `
          <div class="chat-bubble chat-bubble--transfer">
            Transfer ${escapeHtml(formatMoney(item.amount))} ${direction === "out" ? `to ${escapeHtml(toName)}` : `from ${escapeHtml(fromName)}`}
            ${item.description ? ` &mdash; ${escapeHtml(item.description)}` : ""}
          </div>
        `;
        continue;
      }

      const isDebit = type === "debit";
      const bubbleClass = isDebit ? "chat-bubble--debit" : "chat-bubble--credit";
      const badgeClass = isDebit ? "chat-bubble__type-badge--debit" : "chat-bubble__type-badge--credit";
      const sign = isDebit ? "-" : "+";
      const typeLabel = isDebit ? "DEBIT" : "CREDIT";
      const isHiddenPrivate = item.isPrivate && !privateUnlocked;

      if (isHiddenPrivate) {
        html += `
          <div class="chat-bubble chat-bubble--private" data-id="${escapeHtml(item.id)}">
            <span class="chat-bubble__amount">🔒 Private</span>
            <span class="chat-bubble__desc">Tap to unlock</span>
            <div class="chat-bubble__meta">
              <span class="chat-bubble__type-badge ${badgeClass}">${typeLabel}</span>
              <span>${escapeHtml(new Date(item.occurredAt || item.dateKey).toLocaleTimeString(appSettings.locale, { hour: "2-digit", minute: "2-digit" }))}</span>
            </div>
          </div>
        `;
      } else {
        const privateMark = item.isPrivate ? ' <span class="private-badge-inline">🔒</span>' : "";
        html += `
          <div class="chat-bubble ${bubbleClass}" data-id="${escapeHtml(item.id)}" data-searchtext="${escapeHtml((item.description || "").toLowerCase() + " " + (item.category || "").toLowerCase() + " " + item.amount)}">
            <span class="chat-bubble__amount">${sign}${escapeHtml(formatMoney(item.amount))}${privateMark}</span>
            <span class="chat-bubble__desc guest-blur">${escapeHtml(item.description || item.category || "")}</span>
            <div class="chat-bubble__meta">
              <span class="chat-bubble__type-badge ${badgeClass}">${typeLabel}</span>
              <span class="guest-blur">${escapeHtml(item.category || "")}</span>
              <span>${escapeHtml(new Date(item.occurredAt || item.dateKey).toLocaleTimeString(appSettings.locale, { hour: "2-digit", minute: "2-digit" }))}</span>
              ${balanceStr ? `<span class="chat-bubble__balance">Bal: ${escapeHtml(balanceStr)}</span>` : ""}
            </div>
          </div>
        `;
      }
    }

    // Day total at bottom of each group
    if (group.debit > 0 || group.credit > 0) {
      const parts = [];
      if (group.debit > 0)
        parts.push(`<span class="day-total__debit">Spent: -${escapeHtml(formatMoney(group.debit))}</span>`);
      if (group.credit > 0)
        parts.push(`<span class="day-total__credit">Received: +${escapeHtml(formatMoney(group.credit))}</span>`);
      const net = group.credit - group.debit;
      const netClass = net >= 0 ? "day-total__credit" : "day-total__debit";
      parts.push(
        `<span class="${netClass}">Net: ${net >= 0 ? "+" : ""}${escapeHtml(formatMoney(Math.abs(net)))}</span>`
      );
      html += `<div class="chat-day-total">${parts.join('<span class="day-total__sep">&middot;</span>')}</div>`;
    }
  }

  el.accountActivityList.innerHTML = html;
  // Scroll to bottom (latest messages) like WhatsApp — use rAF to ensure
  // DOM is fully laid out after innerHTML + modal transition
  requestAnimationFrame(() => {
    el.accountActivityList.scrollTop = el.accountActivityList.scrollHeight;
  });
}

// ── Chat scroll-to-bottom button (WhatsApp style) ──────────────────────────
const _chatScrollBtn = document.querySelector("#chatScrollBtn");

function updateChatScrollBtn() {
  if (!el.accountActivityList || !_chatScrollBtn) return;
  const list = el.accountActivityList;
  // Show button when user has scrolled up more than 300px from the bottom
  const distFromBottom = list.scrollHeight - list.scrollTop - list.clientHeight;
  if (distFromBottom > 300) {
    _chatScrollBtn.classList.remove("hidden");
  } else {
    _chatScrollBtn.classList.add("hidden");
  }
}

if (el.accountActivityList) {
  el.accountActivityList.addEventListener("scroll", updateChatScrollBtn, { passive: true });
}

if (_chatScrollBtn) {
  _chatScrollBtn.addEventListener("click", () => {
    if (!el.accountActivityList) return;
    el.accountActivityList.scrollTo({
      top: el.accountActivityList.scrollHeight,
      behavior: "smooth",
    });
  });
}

function updateChatTypeIndicator() {
  const badge = document.querySelector("#chatTypeBadge");
  if (!badge) return;
  if (chatForceType === "credit") {
    badge.textContent = "CREDIT";
    badge.className = "chat-type-badge chat-type-badge--credit";
  } else {
    badge.textContent = "DEBIT";
    badge.className = "chat-type-badge chat-type-badge--debit";
  }

  document.querySelectorAll(".chat-chip").forEach((chip) => {
    chip.classList.toggle("active", chip.dataset.chatType === (chatForceType || "debit"));
  });

  const chatMonthGroup = document.querySelector("#chatIncomeMonthGroup");
  if (chatMonthGroup) {
    if (chatForceType === "credit") {
      chatMonthGroup.classList.remove("hidden");
      const now = new Date();
      const thisMonthName = now.toLocaleString("default", { month: "short" });
      const nextDate = new Date(now.getFullYear(), now.getMonth() + 1, 1);
      const nextMonthName = nextDate.toLocaleString("default", { month: "short" });
      const thisEl = document.querySelector("#chatIncomeThisMonthName");
      const nextEl = document.querySelector("#chatIncomeNextMonthName");
      if (thisEl) thisEl.textContent = thisMonthName;
      if (nextEl) nextEl.textContent = nextMonthName;

      const daysInMonth = new Date(now.getFullYear(), now.getMonth() + 1, 0).getDate();
      const thisBtn = document.querySelector("#chatIncomeThisMonth");
      const nextBtn = document.querySelector("#chatIncomeNextMonth");
      if (chatForceType === "credit" && now.getDate() >= daysInMonth - 4) {
        thisBtn?.classList.remove("chat-income-pill--active");
        nextBtn?.classList.add("chat-income-pill--active");
      } else {
        thisBtn?.classList.add("chat-income-pill--active");
        nextBtn?.classList.remove("chat-income-pill--active");
      }
    } else {
      chatMonthGroup.classList.add("hidden");
    }
  }
}

async function handleChatSend() {
  const chatInput = document.querySelector("#chatInput");
  if (!chatInput) return;
  const rawValue = chatInput.value.trim();
  if (!rawValue) return;

  const accountId = activityViewAccountId;
  if (!accountId) return;

  // Multi-line support: split by newlines, parse each line
  const lines = rawValue
    .split(/\n/)
    .map((l) => l.trim())
    .filter(Boolean);
  const transactions = [];
  const errors = [];

  for (const line of lines) {
    const parsed = parseExpense(line);
    if (!parsed.valid) {
      errors.push(line);
      continue;
    }

    let txType;
    if (chatForceType) {
      txType = chatForceType;
    } else {
      txType = parsed.type === "income" ? "credit" : "debit";
    }

    const now = new Date().toISOString();
    // Use overrides for single entries
    const finalCategory = (lines.length === 1 && chatCategoryOverride) ? chatCategoryOverride : parsed.category;
    const finalAmount = (lines.length === 1 && chatAmountOverride != null) ? chatAmountOverride : parsed.amount;

    transactions.push({
      id: crypto.randomUUID(),
      type: txType,
      amount: finalAmount,
      accountId,
      fromAccountId: txType === "debit" ? accountId : null,
      toAccountId: txType === "credit" ? accountId : null,
      category: finalCategory,
      description: parsed.description,
      isPrivate: parsed.isPrivate || false,
      dateKey: parsed.dateKey,
      occurredAt: parsed.occurredAt,
      createdAt: now,
      updatedAt: now,
      deleted: false,
      syncStatus: "pending",
      lastSyncError: "",
    });
  }

  if (transactions.length === 0) {
    showToast(errors.length ? `Could not parse: "${errors[0]}"` : "Could not parse. Try: Lunch 150");
    return;
  }

  // Check balance for debits
  const totalDebit = transactions.filter((t) => t.type === "debit").reduce((s, t) => s + t.amount, 0);
  if (totalDebit > 0) {
    const currentBalance = getAccountBalance(accountId);
    if (totalDebit > currentBalance) {
      const ok = await showConfirm(
        "Insufficient Balance",
        `Total debit: ${formatMoney(totalDebit)}. Current: ${formatMoney(currentBalance)}. Continue?`
      );
      if (!ok) return;
    }
  }

  const sendBtn = document.querySelector("#chatSendBtn");
  if (sendBtn) {
    sendBtn.disabled = true;
    // Send button pulse animation
    sendBtn.classList.add("chat-send-btn--sending");
    sendBtn.addEventListener("animationend", () => sendBtn.classList.remove("chat-send-btn--sending"), { once: true });
    playSound("send");
  }
  try {
    const chatNextBtn = document.querySelector("#chatIncomeNextMonth");
    const useNext = chatNextBtn && chatNextBtn.classList.contains("chat-income-pill--active");
    if (useNext) {
      transactions.filter((t) => t.type === "credit").forEach((t) => { t.forNextMonth = true; });
    }

    // Save all transactions
    for (const tx of transactions) {
      await putExpense(tx);
      logAudit("expense", tx.id, "create", null, tx);
    }

    chatInput.value = "";
    chatInput.style.height = "auto";
    chatForceType = null;
    updateChatTypeIndicator();
    hideChatPreview();

    await refreshUI();
    renderAccountActivity(accountId);

    // Mark newly sent bubbles with send animation
    const txIds = new Set(transactions.map((t) => t.id));
    if (el.accountActivityList) {
      const bubbles = el.accountActivityList.querySelectorAll(".chat-bubble[data-id]");
      for (const bubble of bubbles) {
        if (txIds.has(bubble.dataset.id)) {
          bubble.classList.add("chat-bubble--just-sent");
          bubble.addEventListener("animationend", () => {
            bubble.classList.remove("chat-bubble--just-sent");
          }, { once: true });
        }
      }
      // Smooth scroll to the last sent bubble
      const lastBubble = el.accountActivityList.querySelector(`[data-id="${transactions[transactions.length - 1].id}"]`);
      if (lastBubble) {
        lastBubble.scrollIntoView({ behavior: "smooth", block: "end" });
      }
    }

    const balance = getAccountBalance(accountId);
    el.accountActivityBalance.textContent = formatMoney(balance);

    // Visual + haptic feedback for balance change
    const primaryType = transactions[0]?.type || "debit";
    notifyBalanceChange(primaryType);

    // Undo toast
    const totalAmount = transactions.reduce((s, t) => s + t.amount, 0);
    const msg =
      transactions.length > 1
        ? `${transactions.length} entries added • Total: ${formatMoney(totalAmount)}`
        : `${transactions[0].type === "credit" ? "Credit" : "Debit"}: ${formatMoney(transactions[0].amount)}`;
    showUndoToast(msg, transactions);

    if (errors.length) {
      setTimeout(() => showToast(`${errors.length} line(s) could not be parsed`), 500);
    }

    // Chat encouragement — subtle system-style bubble
    const todayEntries = cachedExpenses.filter((e) => !e.deleted && e.dateKey === localDateKey());
    const monthKey = currentMonthKey();
    const monthSpentChat = cachedExpenses
      .filter((e) => !e.deleted && normalizeType(e.type) === "debit" && String(e.dateKey).startsWith(monthKey))
      .reduce((s, e) => s + (Number(e.amount) || 0), 0);
    const totalBudgetChat = (cachedBudgets || []).reduce((s, b) => s + Number(b.amount || 0), 0);
    const { streak: chatStreak } = calculateStreak(cachedExpenses || []);
    const chatPostMsg = getPostEntryMessage({
      type: primaryType,
      amount: transactions[0].amount,
      category: transactions[0].category,
      todayCount: todayEntries.length,
      monthSpent: monthSpentChat,
      monthBudget: totalBudgetChat,
      streak: chatStreak,
    });
    if (el.accountActivityList) {
      setTimeout(() => {
        const encourageBubble = document.createElement("div");
        encourageBubble.className = "chat-bubble chat-bubble--encourage chat-bubble--just-sent";
        encourageBubble.textContent = chatPostMsg.message;
        el.accountActivityList.appendChild(encourageBubble);
        encourageBubble.scrollIntoView({ behavior: "smooth", block: "end" });
        // Auto-fade after 4 seconds
        setTimeout(() => {
          encourageBubble.style.transition = "opacity 0.5s ease, transform 0.5s ease";
          encourageBubble.style.opacity = "0";
          encourageBubble.style.transform = "translateY(-8px) scale(0.95)";
          encourageBubble.addEventListener("transitionend", () => encourageBubble.remove(), { once: true });
        }, 4000);
      }, 500);
    }

    trackEvent("transaction_added", { count: transactions.length, totalAmount, method: "chat" });
    syncPendingRecords();
  } catch (error) {
    reportError(error, "handleChatSend");
    showToast("Failed to save. Please try again.", "error");
  } finally {
    if (sendBtn) sendBtn.disabled = false;
  }
}

function showUndoToast(message, transactions) {
  const toast = el.toast;
  if (!toast) {
    showToast(message);
    return;
  }

  if (undoTimeout) clearTimeout(undoTimeout);
  clearTimeout(showToast.timer);
  undoTransactions = transactions;

  toast.className = "toast toast--undo";
  toast.classList.remove("hidden");
  toast.innerHTML = `
    <span>${escapeHtml(message)}</span>
    <button type="button" class="toast__undo-btn" id="undoBtn">UNDO</button>
    <div class="toast__undo-timer"><div class="toast__undo-timer-fill"></div></div>
  `;

  const undoBtn = toast.querySelector("#undoBtn");
  if (undoBtn) {
    undoBtn.addEventListener(
      "click",
      async () => {
        clearTimeout(undoTimeout);
        for (const tx of undoTransactions) {
          await putExpense({ ...tx, deleted: true, updatedAt: new Date().toISOString(), syncStatus: "pending" });
          logAudit("expense", tx.id, "delete", tx, null);
        }
        undoTransactions = [];
        toast.classList.add("hidden");
        await refreshUI();
        if (activityViewAccountId) {
          renderAccountActivity(activityViewAccountId);
          const bal = getAccountBalance(activityViewAccountId);
          el.accountActivityBalance.textContent = formatMoney(bal);
        }
        showToast("Undone!");
      },
      { once: true }
    );
  }

  undoTimeout = setTimeout(() => {
    undoTransactions = [];
    toast.classList.add("hidden");
    toast.innerHTML = "";
  }, 4000);
}

let chatCategoryOverride = null;
let chatAmountOverride = null;

function hideChatPreview() {
  const preview = document.querySelector("#chatParsePreview");
  if (preview) {
    preview.classList.add("hidden");
    preview.innerHTML = "";
  }
  chatCategoryOverride = null;
  chatAmountOverride = null;
  // Remove any open pickers
  document.querySelector(".chat-category-picker")?.remove();
  document.querySelector(".chat-amount-editor")?.remove();
}

function updateChatParsePreview(value) {
  const preview = document.querySelector("#chatParsePreview");
  if (!preview) return;

  const rawValue = value.trim();
  if (!rawValue) {
    preview.classList.add("hidden");
    preview.innerHTML = "";
    chatCategoryOverride = null;
    return;
  }

  const lines = rawValue
    .split(/\n/)
    .map((l) => l.trim())
    .filter(Boolean);
  const results = lines.map((line) => parseExpense(line)).filter((r) => r.valid);

  if (results.length === 0) {
    preview.classList.add("hidden");
    preview.innerHTML = "";
    return;
  }

  preview.classList.remove("hidden");

  if (results.length === 1) {
    const r = results[0];
    const txType = chatForceType || (r.type === "income" ? "credit" : "debit");
    const amountClass = txType === "credit" ? "chat-parse-preview__amount--credit" : "";
    const displayCategory = chatCategoryOverride || r.category;
    const displayAmount = chatAmountOverride != null ? chatAmountOverride : r.amount;
    preview.innerHTML = `
      <button type="button" class="chat-parse-preview__item chat-parse-preview__amount chat-parse-preview__amount--editable ${amountClass}" id="chatAmountChip" title="Tap to edit amount">
        ${txType === "credit" ? "+" : "-"}${escapeHtml(formatMoney(displayAmount))}
        <svg width="10" height="10" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.5" stroke-linecap="round"><path d="M12 20h9"/><path d="M16.5 3.5a2.121 2.121 0 0 1 3 3L7 19l-4 1 1-4L16.5 3.5z"/></svg>
      </button>
      <button type="button" class="chat-parse-preview__item chat-parse-preview__category chat-parse-preview__category--editable" id="chatCategoryChip" title="Tap to change category">
        ${escapeHtml(displayCategory)}
        <svg width="10" height="10" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.5" stroke-linecap="round"><path d="M12 20h9"/><path d="M16.5 3.5a2.121 2.121 0 0 1 3 3L7 19l-4 1 1-4L16.5 3.5z"/></svg>
      </button>
      <span class="chat-parse-preview__item">${txType.toUpperCase()}</span>
    `;

    // Attach amount editor
    const amountChip = preview.querySelector("#chatAmountChip");
    if (amountChip) {
      amountChip.addEventListener("click", (e) => {
        e.stopPropagation();
        toggleAmountEditor(displayAmount);
      });
    }

    // Attach category picker
    const chip = preview.querySelector("#chatCategoryChip");
    if (chip) {
      chip.addEventListener("click", (e) => {
        e.stopPropagation();
        toggleCategoryPicker(chip, displayCategory);
      });
    }
  } else {
    const total = results.reduce((s, r) => s + r.amount, 0);
    preview.innerHTML = `
      <span class="chat-parse-preview__item chat-parse-preview__count">${results.length} entries</span>
      <span class="chat-parse-preview__item chat-parse-preview__amount">Total: ${escapeHtml(formatMoney(total))}</span>
    `;
  }
}

function toggleCategoryPicker(anchor, currentCategory) {
  // Remove existing picker
  const existing = document.querySelector(".chat-category-picker");
  if (existing) { existing.remove(); return; }

  const picker = document.createElement("div");
  picker.className = "chat-category-picker";

  const pills = CATEGORIES.map((cat) => {
    const active = cat === currentCategory ? "chat-category-picker__pill--active" : "";
    return `<button type="button" class="chat-category-picker__pill ${active}" data-cat="${escapeHtml(cat)}">${escapeHtml(cat)}</button>`;
  }).join("");

  picker.innerHTML = pills;

  // Position below the preview bar
  const preview = document.querySelector("#chatParsePreview");
  if (preview) preview.parentElement.insertBefore(picker, preview.nextSibling);

  // Handle selection
  picker.addEventListener("click", (e) => {
    const pill = e.target.closest("[data-cat]");
    if (!pill) return;
    chatCategoryOverride = pill.dataset.cat;
    picker.remove();
    // Re-render preview with new category
    const chatInput = document.querySelector("#chatInput");
    if (chatInput) updateChatParsePreview(chatInput.value);
  });

  // Close on outside click
  const closeHandler = (e) => {
    if (!picker.contains(e.target) && e.target !== anchor) {
      picker.remove();
      document.removeEventListener("click", closeHandler);
    }
  };
  setTimeout(() => document.addEventListener("click", closeHandler), 0);
}

function toggleAmountEditor(currentAmount) {
  // Remove existing editors/pickers
  document.querySelector(".chat-amount-editor")?.remove();
  document.querySelector(".chat-category-picker")?.remove();

  const editor = document.createElement("div");
  editor.className = "chat-amount-editor";
  editor.innerHTML = `
    <input type="number" class="chat-amount-editor__input" id="chatAmountEditInput" value="${currentAmount}" min="0" step="any" inputmode="decimal" />
    <button type="button" class="chat-amount-editor__done" id="chatAmountEditDone">
      <svg width="16" height="16" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="3" stroke-linecap="round"><polyline points="20 6 9 17 4 12"/></svg>
    </button>
  `;

  const preview = document.querySelector("#chatParsePreview");
  if (preview) preview.parentElement.insertBefore(editor, preview.nextSibling);

  const input = editor.querySelector("#chatAmountEditInput");
  const doneBtn = editor.querySelector("#chatAmountEditDone");

  if (input) {
    input.focus();
    input.select();
  }

  function applyAmount() {
    const val = parseFloat(input?.value);
    if (val > 0) {
      chatAmountOverride = val;
    }
    editor.remove();
    const chatInput = document.querySelector("#chatInput");
    if (chatInput) updateChatParsePreview(chatInput.value);
  }

  if (doneBtn) doneBtn.addEventListener("click", applyAmount);
  if (input) input.addEventListener("keydown", (e) => {
    if (e.key === "Enter") { e.preventDefault(); applyAmount(); }
    if (e.key === "Escape") { editor.remove(); }
  });

  // Close on outside click
  const closeHandler = (e) => {
    if (!editor.contains(e.target)) {
      editor.remove();
      document.removeEventListener("click", closeHandler);
    }
  };
  setTimeout(() => document.addEventListener("click", closeHandler), 0);
}

// ── Budget Modal ────────────────────────────────────────────────────────────
function openBudgetModal() {
  if (!el.budgetModal) return;
  el.budgetCategory.value = "Food";
  el.budgetAmount.value = "";
  showMessage(el.budgetModalMessage, "");
  openModal(el.budgetModal);
  el.budgetAmount.focus();
}

async function saveBudget() {
  const category = el.budgetCategory.value;
  const amount = Number(el.budgetAmount.value);
  const amountField = el.budgetAmount.closest(".form-field");
  const amountErr = document.getElementById("budgetAmountError");
  clearFieldError(amountField, amountErr);
  showMessage(el.budgetModalMessage, "");
  if (!amount || amount <= 0) {
    setFieldError(amountField, amountErr, "Enter a valid budget amount.");
    return;
  }

  try {
    const existing = cachedBudgets.find((b) => b.category === category);
    const budget = {
      id: existing ? existing.id : crypto.randomUUID(),
      category,
      amount,
      monthKey: "all",
      createdAt: existing?.createdAt || new Date().toISOString(),
      updatedAt: new Date().toISOString(),
    };

    await putBudget(budget);
    logAudit("budget", budget.id, existing ? "update" : "create", existing, budget);
    closeModal(el.budgetModal);
    await refreshUI();
    showToast(`Budget set: ${formatMoney(amount)}/month for ${category}.`);
  } catch (err) {
    showToast("Failed to save budget. Please try again.", "error");
  }
}

async function handleDeleteBudget(budgetId) {
  const confirmed = await showConfirm("Remove Budget", "Remove this budget limit?");
  if (!confirmed) return;
  try {
    const existing = cachedBudgets.find((b) => b.id === budgetId);
    await deleteBudget(budgetId);
    logAudit("budget", budgetId, "delete", existing, null);
    await refreshUI();
    showToast("Budget removed.");
  } catch (err) {
    showToast("Failed to delete budget. Please try again.", "error");
  }
}

// ── Export / Import ─────────────────────────────────────────────────────────
function downloadFile(filename, content, mimeType) {
  const blob = new Blob([content], { type: mimeType });
  const url = URL.createObjectURL(blob);
  const anchor = document.createElement("a");
  anchor.href = url;
  anchor.download = filename;
  document.body.appendChild(anchor);
  anchor.click();
  anchor.remove();
  URL.revokeObjectURL(url);
}

function csvCell(value) {
  return `"${String(value ?? "").replaceAll('"', '""')}"`;
}

function exportCsv() {
  const accountMap = new Map(cachedAccounts.map((a) => [a.id, a.name]));
  const rows = [
    ["Date", "Type", "Amount", "Category", "Description", "Account", "From Account", "To Account", "Sync Status"],
    ...getVisibleExpenses().map((item) => [
      item.dateKey,
      item.type,
      item.amount,
      item.category || "",
      item.description || "",
      item.accountId ? accountMap.get(item.accountId) || item.accountId : "",
      item.fromAccountId ? accountMap.get(item.fromAccountId) || item.fromAccountId : "",
      item.toAccountId ? accountMap.get(item.toAccountId) || item.toAccountId : "",
      item.syncStatus,
    ]),
  ];
  const csv = rows.map((row) => row.map(csvCell).join(",")).join("\n");
  downloadFile(`expenses-${localDateKey()}.csv`, "﻿" + csv, "text/csv;charset=utf-8");
}

function exportJson() {
  const backup = {
    exportedAt: new Date().toISOString(),
    version: 3,
    accounts: cachedAccounts,
    transactions: cachedExpenses,
    budgets: cachedBudgets,
    recurring: cachedRecurring,
  };
  downloadFile(`expenses-backup-${localDateKey()}.json`, JSON.stringify(backup, null, 2), "application/json");
}

/** Sanitize a string field for safe storage (strip HTML tags, limit length). */
function sanitizeImportString(val, maxLen = 500) {
  if (typeof val !== "string") return String(val ?? "");
  return val.replace(/<[^>]*>/g, "").slice(0, maxLen).trim();
}

function validateTransaction(item) {
  if (!item || typeof item !== "object") return false;
  if (typeof item.amount !== "number" && typeof item.amount !== "string") return false;
  const amt = Number(item.amount);
  if (isNaN(amt) || amt <= 0 || amt > 100000000) return false;
  if (!item.type || !["debit", "credit", "transfer", "adjustment", "income", "expense"].includes(String(item.type)))
    return false;
  if (!item.dateKey || !/^\d{4}-\d{2}-\d{2}$/.test(String(item.dateKey))) return false;
  return true;
}

/** Sanitize imported transaction fields in-place (call AFTER validation, BEFORE storage) */
function sanitizeTransaction(item) {
  if (item.description) item.description = sanitizeImportString(item.description, 300);
  if (item.category) item.category = sanitizeImportString(item.category, 100);
}

function validateAccount(item) {
  if (!item || typeof item !== "object") return false;
  if (!item.name || typeof item.name !== "string") return false;
  if (item.openingBalance != null && isNaN(Number(item.openingBalance))) return false;
  return true;
}

async function importJson(file) {
  try {
    const text = await file.text();
    const data = JSON.parse(text);
    let transactions, accounts;
    if (Array.isArray(data)) {
      transactions = data;
      accounts = [];
    } else {
      transactions = data.transactions || [];
      accounts = data.accounts || [];
    }

    const validTransactions = transactions.filter(validateTransaction);
    // Sanitize after validation (separate concerns: validate checks, sanitize cleans)
    validTransactions.forEach(sanitizeTransaction);
    const validAccounts = accounts.filter(validateAccount);
    const skipped = transactions.length - validTransactions.length + accounts.length - validAccounts.length;

    const now = new Date().toISOString();
    const records = validTransactions.map((item) => ({
      ...item,
      id: item.id || crypto.randomUUID(),
      updatedAt: item.updatedAt || now,
      createdAt: item.createdAt || now,
      syncStatus: "pending",
      lastSyncError: "",
    }));
    await bulkPutExpenses(records);
    for (const account of validAccounts) {
      await putAccount({ ...account, syncStatus: "pending", lastSyncError: "" });
    }

    if (data.budgets && Array.isArray(data.budgets)) {
      for (const b of data.budgets) {
        if (b && b.category && b.amount) await putBudget(b);
      }
    }
    if (data.recurring && Array.isArray(data.recurring)) {
      for (const r of data.recurring) {
        if (r && r.id) await putRecurring(r);
      }
    }

    await refreshUI();
    const msg =
      skipped > 0
        ? `${records.length} records restored (${skipped} invalid skipped).`
        : `${records.length} records restored.`;
    showToast(msg);
    syncPendingRecords();
  } catch (error) {
    showToast(error.message);
  } finally {
    el.importJsonInput.value = "";
  }
}

// ── Auth ────────────────────────────────────────────────────────────────────
const emailError = document.querySelector("#emailError");
const passwordError = document.querySelector("#passwordError");
const passwordStrength = document.querySelector("#passwordStrength");
const strengthFill = document.querySelector("#strengthFill");
const strengthLabel = document.querySelector("#strengthLabel");
const signInLoader = document.querySelector("#signInLoader");
const createLoader = document.querySelector("#createLoader");

function validateEmail(email) {
  if (!email) return "Email address is required";
  const re = /^[^\s@]+@[^\s@]+\.[^\s@]+$/;
  if (!re.test(email)) return "Enter a valid email address";
  return "";
}

function validatePassword(password, isCreate = false) {
  if (!password) return "Password is required";
  if (password.length < 6) return "Password must be at least 6 characters";
  if (isCreate && password.length < 8) return "Use 8+ characters for better security";
  return "";
}

function getPasswordStrength(password) {
  if (!password || password.length < 6) return { level: "weak", label: "Weak" };
  let score = 0;
  if (password.length >= 8) score++;
  if (password.length >= 12) score++;
  if (/[A-Z]/.test(password)) score++;
  if (/[0-9]/.test(password)) score++;
  if (/[^A-Za-z0-9]/.test(password)) score++;
  if (score <= 2) return { level: "weak", label: "Weak" };
  if (score <= 3) return { level: "medium", label: "Fair" };
  return { level: "strong", label: "Strong" };
}

function showFieldError(errorEl, inputEl, message) {
  errorEl.textContent = message;
  errorEl.classList.toggle("visible", !!message);
  inputEl.classList.toggle("input-error", !!message);
  inputEl.classList.toggle("input-success", !message && inputEl.value.trim().length > 0);
}

function updatePasswordStrength(password) {
  if (!password) {
    passwordStrength.classList.add("hidden");
    return;
  }
  passwordStrength.classList.remove("hidden");
  const { level, label } = getPasswordStrength(password);
  strengthFill.className = `strength-fill ${level}`;
  strengthLabel.className = `strength-label ${level}`;
  strengthLabel.textContent = label;
}

function setAuthLoading(button, loader, loading) {
  button.disabled = loading;
  button.classList.toggle("loading", loading);
  loader.classList.toggle("hidden", !loading);
}

function validateForm(isCreate = false) {
  const email = el.emailInput.value.trim();
  const password = el.passwordInput.value;
  const emailErr = validateEmail(email);
  const passwordErr = validatePassword(password, isCreate);
  showFieldError(emailError, el.emailInput, emailErr);
  showFieldError(passwordError, el.passwordInput, passwordErr);
  return !emailErr && !passwordErr;
}

function friendlyAuthError(code) {
  const map = {
    "auth/user-not-found": "No account found with this email",
    "auth/wrong-password": "Incorrect password",
    "auth/invalid-credential": "Invalid email or password",
    "auth/email-already-in-use": "An account with this email already exists",
    "auth/weak-password": "Password is too weak — use 6+ characters",
    "auth/too-many-requests": "Too many attempts. Please try again later",
    "auth/network-request-failed": "Network error — check your connection",
    "auth/invalid-email": "Invalid email format",
  };
  return map[code] || "Authentication failed. Please try again.";
}

async function handleSignIn() {
  _authIsCreateMode = false;
  passwordStrength.classList.add("hidden");
  if (!validateForm(false)) return;
  const email = el.emailInput.value.trim();
  const password = el.passwordInput.value;
  setAuthLoading(el.signInBtn, signInLoader, true);
  showMessage(el.authMessage, "");
  try {
    await signInWithEmailAndPassword(auth, email, password);
  } catch (error) {
    showMessage(el.authMessage, friendlyAuthError(error.code), true);
  } finally {
    setAuthLoading(el.signInBtn, signInLoader, false);
  }
}

async function handleCreateAccount() {
  _authIsCreateMode = true;
  updatePasswordStrength(el.passwordInput.value);
  if (!validateForm(true)) return;
  const email = el.emailInput.value.trim();
  const password = el.passwordInput.value;
  setAuthLoading(el.createAccountBtn, createLoader, true);
  showMessage(el.authMessage, "");
  try {
    await createUserWithEmailAndPassword(auth, email, password);
  } catch (error) {
    showMessage(el.authMessage, friendlyAuthError(error.code), true);
  } finally {
    setAuthLoading(el.createAccountBtn, createLoader, false);
  }
}

// Real-time field validation
el.emailInput.addEventListener("blur", () => {
  const err = validateEmail(el.emailInput.value.trim());
  showFieldError(emailError, el.emailInput, err);
});

// Track auth mode — password strength only shows during account creation
let _authIsCreateMode = false;

el.passwordInput.addEventListener("input", () => {
  const password = el.passwordInput.value;
  // Only show password strength meter during account creation, not sign-in
  if (_authIsCreateMode) {
    updatePasswordStrength(password);
  } else {
    passwordStrength.classList.add("hidden");
  }
  if (passwordError.classList.contains("visible")) {
    const err = validatePassword(password, _authIsCreateMode);
    showFieldError(passwordError, el.passwordInput, err);
  }
});

el.passwordInput.addEventListener("blur", () => {
  const err = validatePassword(el.passwordInput.value);
  showFieldError(passwordError, el.passwordInput, err);
});

// ── Data Migration ──────────────────────────────────────────────────────────
async function migrateExistingData() {
  const allTx = await getAllExpenses();
  const allAccounts = await getAllAccounts();
  const needsMigration = allTx.filter((t) => {
    if (t.deleted) return false;
    const type = normalizeType(t.type);
    if (type === "adjustment" || type === "transfer") return false;
    if (t.accountId || t.fromAccountId || t.toAccountId) return false;
    return true;
  });
  if (!needsMigration.length) return;

  const purseAccount = allAccounts.find(
    (a) => a.name.toLowerCase().includes("purse") || (a.type === "cash" && !a.archived)
  );
  const bankAccount = allAccounts.find(
    (a) => a.name.toLowerCase().includes("bank") || (a.type === "bank" && !a.archived)
  );
  if (!purseAccount && !bankAccount) return;

  const now = new Date().toISOString();
  let migrated = 0;
  for (const tx of needsMigration) {
    const desc = (tx.description || "").toLowerCase();
    const payment = (tx.paymentMethod || "").toLowerCase();
    let targetAccountId = null;
    if (payment.includes("cash") || desc.includes("purse")) targetAccountId = purseAccount?.id || null;
    else if (payment.includes("upi") || payment.includes("card") || payment.includes("bank"))
      targetAccountId = bankAccount?.id || null;
    else if (purseAccount && !bankAccount) targetAccountId = purseAccount.id;
    else if (bankAccount && !purseAccount) targetAccountId = bankAccount.id;
    if (!targetAccountId) continue;

    const type = normalizeType(tx.type);
    await putExpense({
      ...tx,
      type,
      accountId: targetAccountId,
      fromAccountId: type === "debit" ? targetAccountId : null,
      toAccountId: type === "credit" ? targetAccountId : null,
      updatedAt: now,
      syncStatus: "pending",
      lastSyncError: "",
    });
    migrated++;
  }
  if (migrated > 0) showToast(`${migrated} transactions linked to accounts.`);
}

// ── Onboarding ──────────────────────────────────────────────────────────────
async function checkOnboarding() {
  const dismissed = await getSetting("onboardingDone");
  if (dismissed) return;
  if (cachedAccounts.length > 0) {
    await putSetting("onboardingDone", true);
    return;
  }
  el.onboardingOverlay.classList.remove("hidden");
}

function showOnboardingStep(step) {
  const steps = el.onboardingOverlay.querySelectorAll("[data-step]");
  steps.forEach((s) => s.classList.toggle("hidden", s.dataset.step !== String(step)));
  const dots = el.onboardingOverlay.querySelectorAll(".onboarding-dot");
  dots.forEach((d) => d.classList.toggle("onboarding-dot--active", d.dataset.dot === String(step)));
}

function dismissOnboarding() {
  el.onboardingOverlay.classList.add("hidden");
  putSetting("onboardingDone", true).catch(() => {});
}

async function onboardingCreateAccount() {
  const nameInput = document.querySelector("#onboardingAccountName");
  const typeInput = document.querySelector("#onboardingAccountType");
  const balanceInput = document.querySelector("#onboardingBalance");
  const name = nameInput ? nameInput.value.trim() : "";
  if (!name) {
    showToast("Please enter an account name.");
    return;
  }

  const now = new Date().toISOString();
  await putAccount({
    id: crypto.randomUUID(),
    name,
    type: typeInput ? typeInput.value : "cash",
    openingBalance: Number(balanceInput?.value || 0),
    openingDate: localDateKey(),
    alias: "",
    archived: false,
    createdAt: now,
    updatedAt: now,
    syncStatus: "pending",
    lastSyncError: "",
  });
  await refreshUI();
  showOnboardingStep(3);
  syncPendingRecords();
}

// ── Activity Log Rendering ──────────────────────────────────────────────────
let auditLogOffset = 0;
const AUDIT_PAGE_SIZE = 50;

async function renderAuditLog(append = false) {
  const container = document.querySelector("#auditLogContainer");
  const loadMoreBtn = document.querySelector("#loadMoreAuditBtn");
  if (!container) return;

  if (!append) auditLogOffset = 0;

  const entries = await getAuditLog(AUDIT_PAGE_SIZE, auditLogOffset);
  const totalCount = await getAuditLogCount();

  if (!entries.length && !append) {
    container.innerHTML = renderEmptyState("activity", "No activity recorded yet.");
    if (loadMoreBtn) loadMoreBtn.classList.add("hidden");
    return;
  }

  const actionIcons = { create: "+", update: "~", delete: "×" };

  const html = entries
    .map(
      (entry) => `
    <div class="audit-log__item">
      <div class="audit-log__icon audit-log__icon--${escapeHtml(entry.action)}">
        ${actionIcons[entry.action] || "?"}
      </div>
      <div class="audit-log__body">
        <div class="audit-log__text">${escapeHtml(formatAuditEntry(entry))}</div>
        <div class="audit-log__time">${escapeHtml(relativeTime(entry.timestamp))}</div>
      </div>
    </div>
  `
    )
    .join("");

  if (append) {
    container.insertAdjacentHTML("beforeend", html);
  } else {
    container.innerHTML = html;
  }

  auditLogOffset += entries.length;
  if (loadMoreBtn) {
    loadMoreBtn.classList.toggle("hidden", auditLogOffset >= totalCount);
  }
}

// ── Settings Panel ──────────────────────────────────────────────────────────
function openSettings() {
  el.settingsPanel.classList.remove("hidden");
  el.settingsPanel.classList.add("open");
  renderAuditLog();
}
function closeSettings() {
  el.settingsPanel.classList.remove("open");
  setTimeout(() => el.settingsPanel.classList.add("hidden"), 300);
}

// ── Reset All Data ─────────────────────────────────────────────────────────
const resetDataModal = document.querySelector("#resetDataModal");
const resetConfirmInput = document.querySelector("#resetConfirmInput");
const resetConfirmBtn = document.querySelector("#resetConfirmBtn");
const resetCancelBtn = document.querySelector("#resetCancelBtn");
const resetAllDataBtn = document.querySelector("#resetAllDataBtn");

function openResetModal() {
  if (!resetDataModal) return;
  resetConfirmInput.value = "";
  resetConfirmBtn.disabled = true;
  resetDataModal.classList.remove("hidden");
  document.body.classList.add("modal-open");
  setTimeout(() => resetConfirmInput.focus(), 200);
}

function closeResetModal() {
  if (!resetDataModal) return;
  resetDataModal.classList.add("hidden");
  document.body.classList.remove("modal-open");
  resetConfirmInput.value = "";
  resetConfirmBtn.disabled = true;
}

if (resetConfirmInput) {
  resetConfirmInput.addEventListener("input", () => {
    const val = resetConfirmInput.value.trim().toUpperCase();
    resetConfirmBtn.disabled = val !== "DELETE";
  });
}

if (resetAllDataBtn) {
  resetAllDataBtn.addEventListener("click", openResetModal);
}

if (resetCancelBtn) {
  resetCancelBtn.addEventListener("click", closeResetModal);
}

if (resetDataModal) {
  resetDataModal.addEventListener("click", (e) => {
    if (e.target === resetDataModal) closeResetModal();
  });
}

if (resetConfirmBtn) {
  resetConfirmBtn.addEventListener("click", async () => {
    if (resetConfirmInput.value.trim().toUpperCase() !== "DELETE") return;

    resetConfirmBtn.disabled = true;
    resetConfirmBtn.textContent = "Deleting…";

    try {
      await resetAllData();

      // Clear localStorage items
      localStorage.removeItem("displayName");
      localStorage.removeItem("appLockEnabled");
      localStorage.removeItem("appLockToken");
      localStorage.removeItem("defaultAccount");

      // Clear in-memory caches
      cachedExpenses.length = 0;
      cachedAccounts.length = 0;
      cachedBudgets.length = 0;
      cachedRecurring.length = 0;
      cachedWaterRotations.length = 0;
      balanceCache.clear();

      closeResetModal();
      closeSettings();
      showToast("✅ All data erased successfully.", "success");

      // Reload app after short delay for clean state
      setTimeout(() => location.reload(), 800);
    } catch (err) {
      console.error("Reset failed:", err);
      showToast("❌ Failed to reset data. Try again.", "error");
      resetConfirmBtn.disabled = false;
      resetConfirmBtn.textContent = "Delete All Data";
    }
  });
}

// ── Privacy Lock System (PIN / Pattern / Biometric) ────────────────────────

// --- Hashing helper ---
// Uses a per-device random salt stored in localStorage (falls back to a fixed salt for backward compatibility)
function _getPrivacySalt() {
  let salt = localStorage.getItem("_privacy_salt");
  if (!salt) {
    // Check if user already has a hash with the old salt — keep old salt for backward compat
    const hasExistingLock = localStorage.getItem("guestMode") === "true" || privacyLockHash;
    if (hasExistingLock) {
      salt = "expense-privacy-salt"; // Legacy salt for existing users
    } else {
      salt = crypto.randomUUID(); // Random per-device salt for new users
    }
    localStorage.setItem("_privacy_salt", salt);
  }
  return salt;
}

// Legacy hash (single SHA-256) — kept for backward compat with existing PINs
async function _hashSecretLegacy(str) {
  const salt = _getPrivacySalt();
  const data = new TextEncoder().encode(str + salt);
  const buf = await crypto.subtle.digest("SHA-256", data);
  return Array.from(new Uint8Array(buf)).map(b => b.toString(16).padStart(2, "0")).join("");
}

// Strong hash (PBKDF2 with 100k iterations) — used for all NEW PINs
async function hashSecret(str) {
  // Ensure privacy lock config is loaded before hashing (prevents race condition)
  if (!_privacyLockLoaded) await _privacyLockReady;
  const salt = _getPrivacySalt();
  const enc = new TextEncoder();
  const keyMaterial = await crypto.subtle.importKey("raw", enc.encode(str), "PBKDF2", false, ["deriveBits"]);
  const buf = await crypto.subtle.deriveBits(
    { name: "PBKDF2", salt: enc.encode(salt), iterations: 100000, hash: "SHA-256" },
    keyMaterial,
    256
  );
  return Array.from(new Uint8Array(buf)).map(b => b.toString(16).padStart(2, "0")).join("");
}

// Verify input against stored hash — tries PBKDF2 first, falls back to legacy SHA-256.
// On legacy match, auto-upgrades to PBKDF2.
async function verifySecret(input) {
  if (!_privacyLockLoaded) await _privacyLockReady;
  const newHash = await hashSecret(input);
  if (newHash === privacyLockHash) return true;
  // Fallback: check legacy hash for backward compat
  const legacyHash = await _hashSecretLegacy(input);
  if (legacyHash === privacyLockHash) {
    // Auto-upgrade to PBKDF2
    privacyLockHash = newHash;
    await putSetting("privacyLockHash", newHash);
    return true;
  }
  return false;
}

// --- State ---
let guestModeActive = sessionStorage.getItem("guestMode") === "true"; // sessionStorage: cleared on tab close
let privateUnlocked = false;
let privacyLockMethod = null;   // "pin" | "pattern" | "biometric" | null
let privacyLockHash = null;
let _unlockResolve = null;      // for promise-based unlock
let _privacyLockLoaded = false; // Flag to track if async load is complete

// Load saved lock config
const _privacyLockReady = (async function loadPrivacyLock() {
  privacyLockMethod = await getSetting("privacyLockMethod");
  privacyLockHash = await getSetting("privacyLockHash");
  _privacyLockLoaded = true;
  updatePrivacyLockStatus();
})();

function updatePrivacyLockStatus() {
  const statusEl = document.querySelector("#privacyLockStatus");
  const setupBtn = document.querySelector("#setupPrivacyLockBtn");
  if (!statusEl) return;
  if (privacyLockMethod) {
    const labels = { pin: "🔢 PIN", pattern: "⬡ Pattern", biometric: "👆 Biometric" };
    statusEl.textContent = `${labels[privacyLockMethod] || privacyLockMethod} is active`;
    if (setupBtn) setupBtn.textContent = "Change";
  } else {
    statusEl.textContent = "Not set — tap to configure PIN or Pattern";
    if (setupBtn) setupBtn.textContent = "Setup";
  }
}

function hasPrivacyLock() {
  return !!privacyLockMethod;
}

// --- PIN pad logic (reusable for setup + unlock) ---
function initPinPad(container, dotsContainer, onComplete) {
  let pin = "";
  const dots = dotsContainer.querySelectorAll(".pin-dot");
  const updateDots = () => dots.forEach((d, i) => {
    d.classList.toggle("pin-dot--filled", i < pin.length);
    d.classList.remove("pin-dot--error");
  });
  const showError = () => {
    dots.forEach(d => { d.classList.add("pin-dot--error"); d.classList.remove("pin-dot--filled"); });
    setTimeout(() => { pin = ""; updateDots(); }, 500);
  };

  container.querySelectorAll(".pin-key[data-key]").forEach(key => {
    key.onclick = () => {
      if (navigator.vibrate) navigator.vibrate(10);
      const k = key.dataset.key;
      if (k === "back") { pin = pin.slice(0, -1); updateDots(); return; }
      if (pin.length >= 4) return;
      pin += k;
      updateDots();
      if (pin.length === 4) onComplete(pin, showError);
    };
  });

  return { reset() { pin = ""; updateDots(); }, showError };
}

// --- Pattern grid logic (reusable) ---
function initPatternGrid(gridEl, onComplete) {
  let sequence = [];
  let drawing = false;
  const dots = gridEl.querySelectorAll(".pattern-dot");
  let svgEl = gridEl.querySelector(".pattern-svg");
  if (!svgEl) {
    svgEl = document.createElementNS("http://www.w3.org/2000/svg", "svg");
    svgEl.classList.add("pattern-svg");
    gridEl.appendChild(svgEl);
  }

  function getDotCenter(dot) {
    const gr = gridEl.getBoundingClientRect();
    const dr = dot.getBoundingClientRect();
    return { x: dr.left + dr.width / 2 - gr.left, y: dr.top + dr.height / 2 - gr.top };
  }

  function drawLines(seq, cls = "") {
    svgEl.innerHTML = "";
    for (let i = 1; i < seq.length; i++) {
      const a = getDotCenter(dots[seq[i - 1]]);
      const b = getDotCenter(dots[seq[i]]);
      const line = document.createElementNS("http://www.w3.org/2000/svg", "line");
      line.setAttribute("x1", a.x); line.setAttribute("y1", a.y);
      line.setAttribute("x2", b.x); line.setAttribute("y2", b.y);
      line.classList.add("pattern-line");
      if (cls) line.classList.add(cls);
      svgEl.appendChild(line);
    }
  }

  function resetGrid() {
    sequence = [];
    drawing = false;
    dots.forEach(d => { d.classList.remove("pattern-dot--active", "pattern-dot--error"); });
    svgEl.innerHTML = "";
  }

  function showError() {
    dots.forEach(d => { if (d.classList.contains("pattern-dot--active")) d.classList.add("pattern-dot--error"); });
    drawLines(sequence, "pattern-line--error");
    setTimeout(resetGrid, 600);
  }

  function hitTest(x, y) {
    for (let i = 0; i < dots.length; i++) {
      const r = dots[i].getBoundingClientRect();
      const cx = r.left + r.width / 2, cy = r.top + r.height / 2;
      if (Math.hypot(x - cx, y - cy) < 28) return i;
    }
    return -1;
  }

  function addDot(idx) {
    if (idx < 0 || sequence.includes(idx)) return;
    sequence.push(idx);
    dots[idx].classList.add("pattern-dot--active");
    if (navigator.vibrate) navigator.vibrate(10);
    drawLines(sequence);
  }

  function onPointerDown(e) {
    e.preventDefault();
    resetGrid();
    drawing = true;
    const t = e.touches ? e.touches[0] : e;
    addDot(hitTest(t.clientX, t.clientY));
  }
  function onPointerMove(e) {
    if (!drawing) return;
    e.preventDefault();
    const t = e.touches ? e.touches[0] : e;
    addDot(hitTest(t.clientX, t.clientY));
  }
  function onPointerUp(e) {
    if (!drawing) return;
    drawing = false;
    if (sequence.length >= 4) {
      onComplete(sequence.join(","), showError);
    } else if (sequence.length > 0) {
      showError();
    }
  }

  gridEl.addEventListener("mousedown", onPointerDown);
  gridEl.addEventListener("mousemove", onPointerMove);
  gridEl.addEventListener("mouseup", onPointerUp);
  gridEl.addEventListener("touchstart", onPointerDown, { passive: false });
  gridEl.addEventListener("touchmove", onPointerMove, { passive: false });
  gridEl.addEventListener("touchend", onPointerUp);

  return { reset: resetGrid, showError };
}

// --- Setup Modal ---
const plSetup = document.querySelector("#privacyLockSetup");
const plSetupClose = document.querySelector("#plSetupClose");
const plMethodChooser = document.querySelector("#plMethodChooser");
const plPinSetup = document.querySelector("#plPinSetup");
const plPatternSetup = document.querySelector("#plPatternSetup");
const plPinLabel = document.querySelector("#plPinLabel");
const plPatternLabel = document.querySelector("#plPatternLabel");
const plRemoveLockBtn = document.querySelector("#plRemoveLockBtn");
const plSetupFooter = document.querySelector("#plSetupFooter");
let setupPinPad = null, setupPatternGrid = null;
let setupStep = "choose"; // "choose" | "enter" | "confirm"
let setupTempValue = "";

function openPrivacyLockSetup() {
  if (!plSetup) return;
  setupStep = "choose";
  setupTempValue = "";
  plMethodChooser.classList.remove("hidden");
  plPinSetup.classList.add("hidden");
  plPatternSetup.classList.add("hidden");
  plSetupFooter.style.display = privacyLockMethod ? "flex" : "none";
  plRemoveLockBtn.style.display = privacyLockMethod ? "inline-flex" : "none";
  plSetup.classList.remove("hidden");
  document.body.classList.add("modal-open");
}

function closePrivacyLockSetup() {
  if (!plSetup) return;
  plSetup.classList.add("hidden");
  document.body.classList.remove("modal-open");
}

if (document.querySelector("#setupPrivacyLockBtn"))
  document.querySelector("#setupPrivacyLockBtn").addEventListener("click", openPrivacyLockSetup);
if (plSetupClose) plSetupClose.addEventListener("click", closePrivacyLockSetup);
if (plSetup) plSetup.addEventListener("click", (e) => { if (e.target === plSetup) closePrivacyLockSetup(); });

// Method card clicks
if (plMethodChooser) {
  plMethodChooser.addEventListener("click", async (e) => {
    const card = e.target.closest("[data-method]");
    if (!card) return;
    const method = card.dataset.method;

    if (method === "biometric") {
      try {
        const ok = await verifyWithBiometrics();
        if (ok) {
          privacyLockMethod = "biometric";
          privacyLockHash = null;
          await putSetting("privacyLockMethod", "biometric");
          await putSetting("privacyLockHash", null);
          updatePrivacyLockStatus();
          closePrivacyLockSetup();
          showToast("👆 Biometric lock set!", "success");
        }
      } catch { showToast("Biometric not available", "error"); }
      return;
    }

    if (method === "pin") {
      plMethodChooser.classList.add("hidden");
      plPinSetup.classList.remove("hidden");
      plPinLabel.textContent = "Enter a 4-digit PIN:";
      setupStep = "enter";
      if (!setupPinPad) {
        setupPinPad = initPinPad(plPinSetup, document.querySelector("#plPinDots"), async (pin, showErr) => {
          if (setupStep === "enter") {
            setupTempValue = pin;
            setupStep = "confirm";
            plPinLabel.textContent = "Confirm your PIN:";
            setupPinPad.reset();
          } else if (setupStep === "confirm") {
            if (pin === setupTempValue) {
              privacyLockMethod = "pin";
              privacyLockHash = await hashSecret(pin);
              await putSetting("privacyLockMethod", "pin");
              await putSetting("privacyLockHash", privacyLockHash);
              updatePrivacyLockStatus();
              closePrivacyLockSetup();
              showToast("🔢 PIN lock set!", "success");
            } else {
              showErr();
              showToast("PINs don't match — try again", "warning");
              setupStep = "enter";
              plPinLabel.textContent = "Enter a 4-digit PIN:";
            }
          }
        });
      } else { setupPinPad.reset(); }
    }

    if (method === "pattern") {
      plMethodChooser.classList.add("hidden");
      plPatternSetup.classList.remove("hidden");
      plPatternLabel.textContent = "Draw your pattern (connect at least 4 dots):";
      setupStep = "enter";
      if (!setupPatternGrid) {
        setupPatternGrid = initPatternGrid(document.querySelector("#plPatternGrid"), async (pat, showErr) => {
          if (setupStep === "enter") {
            setupTempValue = pat;
            setupStep = "confirm";
            plPatternLabel.textContent = "Confirm your pattern:";
          } else if (setupStep === "confirm") {
            if (pat === setupTempValue) {
              privacyLockMethod = "pattern";
              privacyLockHash = await hashSecret(pat);
              await putSetting("privacyLockMethod", "pattern");
              await putSetting("privacyLockHash", privacyLockHash);
              updatePrivacyLockStatus();
              closePrivacyLockSetup();
              showToast("⬡ Pattern lock set!", "success");
            } else {
              showErr();
              showToast("Patterns don't match — try again", "warning");
              setupStep = "enter";
              plPatternLabel.textContent = "Draw your pattern:";
            }
          }
        });
      } else { setupPatternGrid.reset(); }
    }
  });
}

// Pattern reset button
const plPatternReset = document.querySelector("#plPatternReset");
if (plPatternReset) plPatternReset.addEventListener("click", () => {
  setupStep = "enter";
  setupTempValue = "";
  plPatternLabel.textContent = "Draw your pattern (connect at least 4 dots):";
  if (setupPatternGrid) setupPatternGrid.reset();
});

// Remove lock
if (plRemoveLockBtn) {
  plRemoveLockBtn.addEventListener("click", async () => {
    const ok = await showConfirm("Remove Privacy Lock", "This will remove your PIN/Pattern lock. Continue?");
    if (!ok) return;
    privacyLockMethod = null;
    privacyLockHash = null;
    await putSetting("privacyLockMethod", null);
    await putSetting("privacyLockHash", null);
    updatePrivacyLockStatus();
    closePrivacyLockSetup();
    showToast("Privacy lock removed", "success");
  });
}

// --- Unlock Overlay ---
const privacyUnlockEl = document.querySelector("#privacyUnlock");
const unlockTitle = document.querySelector("#unlockTitle");
const unlockSubtitle = document.querySelector("#unlockSubtitle");
const unlockPinView = document.querySelector("#unlockPinView");
const unlockPatternView = document.querySelector("#unlockPatternView");
const unlockBiometricBtn = document.querySelector("#unlockBiometricBtn");
const unlockCancelBtn = document.querySelector("#unlockCancelBtn");
let unlockPinPad = null, unlockPatternInst = null;

function showPrivacyUnlock() {
  return new Promise((resolve) => {
    if (!hasPrivacyLock()) { resolve(true); return; }
    _unlockResolve = resolve;

    // Show the right view based on method
    unlockPinView.classList.toggle("hidden", privacyLockMethod !== "pin");
    unlockPatternView.classList.toggle("hidden", privacyLockMethod !== "pattern");

    if (privacyLockMethod === "pin") {
      unlockSubtitle.textContent = "Enter your 4-digit PIN";
      if (!unlockPinPad) {
        unlockPinPad = initPinPad(unlockPinView, document.querySelector("#unlockPinDots"), async (pin, showErr) => {
          if (await verifySecret(pin)) { resolveUnlock(true); }
          else { showErr(); if (navigator.vibrate) navigator.vibrate([100, 50, 100]); }
        });
      } else { unlockPinPad.reset(); }
    } else if (privacyLockMethod === "pattern") {
      unlockSubtitle.textContent = "Draw your pattern";
      if (!unlockPatternInst) {
        unlockPatternInst = initPatternGrid(document.querySelector("#unlockPatternGrid"), async (pat, showErr) => {
          if (await verifySecret(pat)) { resolveUnlock(true); }
          else { showErr(); if (navigator.vibrate) navigator.vibrate([100, 50, 100]); }
        });
      } else { unlockPatternInst.reset(); }
    } else if (privacyLockMethod === "biometric") {
      unlockPinView.classList.add("hidden");
      unlockPatternView.classList.add("hidden");
      unlockSubtitle.textContent = "Use biometric to unlock";
      // Auto-trigger biometric
      triggerBiometricUnlock();
    }

    // Always show biometric button as an alternative if WebAuthn available
    unlockBiometricBtn.style.display = privacyLockMethod !== "biometric" && appLockEnabledCache ? "inline-flex" : (privacyLockMethod === "biometric" ? "inline-flex" : "none");

    privacyUnlockEl.classList.remove("hidden");
    document.body.classList.add("modal-open");
  });
}

function resolveUnlock(result) {
  privacyUnlockEl.classList.add("hidden");
  document.body.classList.remove("modal-open");
  if (_unlockResolve) { _unlockResolve(result); _unlockResolve = null; }
}

async function triggerBiometricUnlock() {
  try {
    const ok = await verifyWithBiometrics();
    if (ok) resolveUnlock(true);
  } catch { showToast("Biometric failed", "error"); }
}

if (unlockBiometricBtn) unlockBiometricBtn.addEventListener("click", triggerBiometricUnlock);
if (unlockCancelBtn) unlockCancelBtn.addEventListener("click", () => resolveUnlock(false));

// --- Guest Mode (now uses Privacy Lock) ---
const guestModeBtn = document.querySelector("#guestModeBtn");
const guestModeSettingToggle = document.querySelector("#guestModeSettingToggle");
const guestIconOff = document.querySelector(".guest-icon--off");
const guestIconOn = document.querySelector(".guest-icon--on");

function applyGuestMode(active) {
  guestModeActive = active;
  sessionStorage.setItem("guestMode", active ? "true" : "false");
  document.body.classList.toggle("guest-mode", active);
  if (guestModeBtn) {
    guestModeBtn.setAttribute("aria-pressed", active ? "true" : "false");
    guestModeBtn.title = active ? "Guest Mode ON — tap to disable" : "Guest Mode";
    guestModeBtn.classList.toggle("guest-mode-btn--active", active);
  }
  if (guestIconOff) guestIconOff.style.display = active ? "none" : "";
  if (guestIconOn) guestIconOn.style.display = active ? "" : "none";
  if (guestModeSettingToggle) guestModeSettingToggle.checked = active;
  renderHistory();
  if (typeof renderRecentTransactions === "function") renderRecentTransactions();
  if (activityViewAccountId) renderAccountActivity(activityViewAccountId);
}

async function toggleGuestMode() {
  if (guestModeActive) {
    // --- Unlocking: always require verification ---
    if (hasPrivacyLock()) {
      const ok = await showPrivacyUnlock();
      if (!ok) return;
    } else if (appLockEnabledCache) {
      try {
        const ok = await verifyWithBiometrics();
        if (!ok) return;
      } catch { showToast("Biometric failed — guest mode stays on", "warning"); return; }
    } else {
      // No lock at all — force setup before allowing unlock
      showToast("🔐 Set a Privacy Lock first to unlock Guest Mode", "warning");
      openPrivacyLockSetup();
      return;
    }
    applyGuestMode(false);
    showToast("Guest mode off — full data visible", "success");
  } else {
    // --- Enabling: require a lock to be configured first ---
    if (!hasPrivacyLock() && !appLockEnabledCache) {
      showToast("🔐 Set a Privacy Lock first so only you can disable Guest Mode", "warning");
      openPrivacyLockSetup();
      return;
    }
    applyGuestMode(true);
    showToast("👤 Guest mode on — details hidden", "success");
  }
}

if (guestModeBtn) guestModeBtn.addEventListener("click", toggleGuestMode);
if (guestModeSettingToggle) {
  guestModeSettingToggle.checked = guestModeActive;
  guestModeSettingToggle.addEventListener("change", toggleGuestMode);
}

if (guestModeActive) applyGuestMode(true);

// --- Private Transactions (now uses Privacy Lock) ---
async function unlockPrivateEntries() {
  if (hasPrivacyLock()) {
    const ok = await showPrivacyUnlock();
    if (!ok) return;
  } else if (appLockEnabledCache) {
    try { const ok = await verifyWithBiometrics(); if (!ok) return; }
    catch { showToast("Biometric failed", "error"); return; }
  } else {
    showToast("🔐 Set a Privacy Lock first to view private entries", "warning");
    openPrivacyLockSetup();
    return;
  }
  privateUnlocked = true;
  renderHistory();
  if (activityViewAccountId) renderAccountActivity(activityViewAccountId);
  showToast("🔓 Private entries unlocked for this session", "success");
}

async function togglePrivateFlag(id) {
  const expense = await getExpense(id);
  if (!expense) return;
  const wasPrivate = expense.isPrivate;
  expense.isPrivate = !wasPrivate;
  expense.updatedAt = new Date().toISOString();
  expense.syncStatus = "pending";
  await putExpense(expense);
  logAudit("expense", id, "update", { isPrivate: wasPrivate }, { isPrivate: expense.isPrivate });
  await refreshUI();
  if (activityViewAccountId) renderAccountActivity(activityViewAccountId);
  showToast(expense.isPrivate ? "🔒 Marked as private" : "🔓 Removed private flag", "success");
  syncPendingRecords();
}

// ── Filter Sheet (mobile) ───────────────────────────────────────────────────
let _filterSheetCloseTimer = null;
function openFilterSheet() {
  // Cancel any pending close animation to prevent race condition
  if (_filterSheetCloseTimer) { clearTimeout(_filterSheetCloseTimer); _filterSheetCloseTimer = null; }
  el.filterSheet.classList.remove("hidden");
  el.filterSheet.classList.add("open");
  document.body.classList.add("modal-open");
}
function closeFilterSheet() {
  el.filterSheet.classList.remove("open");
  document.body.classList.remove("modal-open");
  if (_filterSheetCloseTimer) clearTimeout(_filterSheetCloseTimer);
  _filterSheetCloseTimer = setTimeout(() => { el.filterSheet.classList.add("hidden"); _filterSheetCloseTimer = null; }, 300);
}

function applyMobileFilters() {
  const mobileSearch = document.querySelector("#mobileSearchInput");
  const mobileType = document.querySelector("#mobileTypeFilter");
  const mobileAccount = document.querySelector("#mobileAccountFilter");
  const mobileStart = document.querySelector("#mobileDateStart");
  const mobileEnd = document.querySelector("#mobileDateEnd");
  const mobileMin = document.querySelector("#mobileAmountMin");
  const mobileMax = document.querySelector("#mobileAmountMax");

  if (el.searchInput && mobileSearch) el.searchInput.value = mobileSearch.value;
  if (el.typeFilter && mobileType) el.typeFilter.value = mobileType.value;
  if (el.accountFilter && mobileAccount) el.accountFilter.value = mobileAccount.value;
  if (el.dateRangeStart && mobileStart) el.dateRangeStart.value = mobileStart.value;
  if (el.dateRangeEnd && mobileEnd) el.dateRangeEnd.value = mobileEnd.value;
  if (el.amountMin && mobileMin) el.amountMin.value = mobileMin.value;
  if (el.amountMax && mobileMax) el.amountMax.value = mobileMax.value;

  renderHistory();
  closeFilterSheet();
}

// ── Event Listeners ─────────────────────────────────────────────────────────

// PWA Install
window.addEventListener("beforeinstallprompt", (event) => {
  event.preventDefault();
  installPrompt = event;
  el.installBtn.classList.remove("hidden");
  renderInstallBanner(); // Show promotional banner on dashboard
});
window.addEventListener("appinstalled", () => {
  installPrompt = null;
  showToast("App installed.");
});

// Re-lock on visibility change with grace period (user switches away and comes back)
let lastUnlockTime = 0;
let appLockEnabledCache = false;
const LOCK_GRACE_PERIOD_MS = 30000;

document.addEventListener("visibilitychange", () => {
  if (document.visibilityState === "hidden") return;
  if (!currentUser) return;
  if (!appLockEnabledCache) return;
  const elapsed = Date.now() - lastUnlockTime;
  if (elapsed < LOCK_GRACE_PERIOD_MS) return;
  const ls = document.querySelector("#lockScreen");
  if (ls && ls.classList.contains("hidden")) {
    ls.classList.remove("hidden");
    attemptUnlock();
  }
});

// Network
window.addEventListener("online", () => {
  setNetworkBadge();
  showToast("Online. Syncing...", "success");
  syncPendingRecords();
});
window.addEventListener("offline", () => {
  setNetworkBadge();
  showToast("Offline. Data saved locally.", "warning");
});

// Install button
el.installBtn.addEventListener("click", async () => {
  if (installPrompt) {
    installPrompt.prompt();
    await installPrompt.userChoice;
    installPrompt = null;
    return;
  }
  showToast("Use browser menu to install.");
});

// Auth
const authForm = document.querySelector("#authForm");
if (authForm)
  authForm.addEventListener("submit", (e) => {
    e.preventDefault();
    handleSignIn();
  });
el.createAccountBtn.addEventListener("click", (e) => {
  e.preventDefault();
  handleCreateAccount();
});
el.logoutBtn.addEventListener("click", async () => {
  const confirmed = await showConfirm("Sign Out", "Are you sure you want to sign out?");
  if (confirmed) signOut(auth);
});

// Password toggle
document.querySelector("#togglePasswordBtn").addEventListener("click", () => {
  const input = el.passwordInput;
  const isHidden = input.type === "password";
  input.type = isHidden ? "text" : "password";
  document.querySelector("#eyeIcon").style.display = isHidden ? "none" : "";
  document.querySelector("#eyeOffIcon").style.display = isHidden ? "" : "none";
});

// Dark mode
el.darkModeToggle.addEventListener("click", toggleDarkMode);
const darkModeSetting = document.querySelector("#darkModeSettingToggle");
if (darkModeSetting) darkModeSetting.addEventListener("change", toggleDarkMode);

// Celebration Sounds toggle
const celebrationSoundsToggle = document.querySelector("#celebrationSoundsToggle");
if (celebrationSoundsToggle) {
  celebrationSoundsToggle.checked = isSoundEnabled();
  celebrationSoundsToggle.addEventListener("change", () => {
    setSoundEnabled(celebrationSoundsToggle.checked);
    if (celebrationSoundsToggle.checked) {
      playSound("pop"); // Let user hear what it sounds like
    }
  });
}

// Fresh Start Mode toggle
const freshStartToggle = document.querySelector("#freshStartToggle");
if (freshStartToggle) {
  freshStartToggle.checked = freshStartEnabled;
  freshStartToggle.addEventListener("change", async () => {
    freshStartEnabled = freshStartToggle.checked;
    showingArchivedData = false;
    await putSetting("freshStartMode", freshStartEnabled);
    recomputeVisibleExpenses();
    renderHistory();
    renderRecentTransactions();
    renderFreshStartBar();
    showToast(freshStartEnabled
      ? "🧹 Fresh Start ON — only this year's data visible"
      : "📂 All data visible now", "info", 2500);
  });
}

// Fresh Start: Peek at archived data (History tab toggle)
const freshStartPeekBtn = document.getElementById("freshStartPeekBtn");
if (freshStartPeekBtn) {
  freshStartPeekBtn.addEventListener("click", () => {
    showingArchivedData = !showingArchivedData;
    recomputeVisibleExpenses();
    renderHistory();
    renderRecentTransactions();
    renderInsightsKpi();
    renderInsightsForTab(activeInsightsTab);
    renderFreshStartBar();
    haptic("light");
  });
}

function renderFreshStartBar() {
  const bar = document.getElementById("freshStartBar");
  const yearEl = document.getElementById("freshStartYear");
  const peekBtn = document.getElementById("freshStartPeekBtn");
  if (!bar) return;

  if (freshStartEnabled) {
    bar.classList.remove("hidden");
    if (yearEl) yearEl.textContent = new Date().getFullYear();
    if (peekBtn) {
      peekBtn.textContent = showingArchivedData ? "Hide previous years" : "View previous years";
      peekBtn.classList.toggle("fresh-start-bar__btn--active", showingArchivedData);
    }
  } else {
    bar.classList.add("hidden");
  }
}

// App Lock
const appLockToggle = document.querySelector("#appLockToggle");
if (appLockToggle) {
  isAppLockEnabled().then((enabled) => {
    appLockToggle.checked = enabled;
    appLockEnabledCache = enabled;
  });
  isWebAuthnAvailable().then((available) => {
    if (!available) {
      appLockToggle.disabled = true;
      const desc = appLockToggle.closest(".settings-item")?.querySelector(".settings-item__desc");
      if (desc) desc.textContent = "Biometrics not available on this device";
    }
  });
  appLockToggle.addEventListener("change", async () => {
    try {
      if (appLockToggle.checked) {
        await enableAppLock();
        appLockEnabledCache = true;
        showToast("App lock enabled. You'll need biometrics to open the app.");
      } else {
        const verified = await verifyWithBiometrics();
        if (!verified) {
          appLockToggle.checked = true;
          return;
        }
        await disableAppLock();
        appLockEnabledCache = false;
        showToast("App lock disabled.");
      }
    } catch (err) {
      appLockToggle.checked = !appLockToggle.checked;
      showToast(err.message || "Failed to set up app lock.");
    }
  });
}

// Lock screen unlock button
const unlockBtn = document.querySelector("#unlockBtn");
const lockScreen = document.querySelector("#lockScreen");
const lockMessage = document.querySelector("#lockMessage");
const lockSignOutBtn = document.querySelector("#lockSignOutBtn");
let biometricFailCount = 0;

async function attemptUnlock() {
  if (lockMessage) lockMessage.textContent = "";
  try {
    const success = await verifyWithBiometrics();
    if (success) {
      lockScreen.classList.add("hidden");
      document.body.classList.remove("app-locked");
      lastUnlockTime = Date.now();
      biometricFailCount = 0;
      if (lockSignOutBtn) lockSignOutBtn.classList.add("hidden");
    }
  } catch (err) {
    biometricFailCount++;
    if (biometricFailCount >= 3 && lockSignOutBtn) {
      lockSignOutBtn.classList.remove("hidden");
    }
    if (lockMessage) {
      if (biometricFailCount >= 3) {
        lockMessage.textContent = "Multiple failures. Sign out to regain access.";
      } else {
        lockMessage.textContent =
          err.name === "NotAllowedError"
            ? "Authentication cancelled. Tap to try again."
            : "Authentication failed. Tap to try again.";
      }
    }
  }
}

if (unlockBtn) unlockBtn.addEventListener("click", attemptUnlock);
if (lockSignOutBtn)
  lockSignOutBtn.addEventListener("click", async () => {
    const confirmed = await showConfirm(
      "Sign Out",
      "This will sign you out. You'll need your email and password to sign back in."
    );
    if (confirmed) {
      lockScreen.classList.add("hidden");
      document.body.classList.remove("app-locked");
      await disableAppLock();
      appLockEnabledCache = false;
      signOut(auth);
    }
  });

// Tab navigation
for (const tab of tabs) {
  tab.btn.addEventListener("click", () => switchTab(tab.key));
}

// Arrow key navigation for tabs (WAI-ARIA pattern)
const tabList = document.querySelector('[role="tablist"]');
if (tabList) {
  tabList.addEventListener("keydown", (e) => {
    const tabBtns = tabs.map((t) => t.btn);
    const idx = tabBtns.indexOf(e.target);
    if (idx === -1) return;
    let next = -1;
    if (e.key === "ArrowRight" || e.key === "ArrowDown") next = (idx + 1) % tabBtns.length;
    else if (e.key === "ArrowLeft" || e.key === "ArrowUp") next = (idx - 1 + tabBtns.length) % tabBtns.length;
    if (next >= 0) {
      e.preventDefault();
      tabBtns[next].focus();
      switchTab(tabs[next].key);
    }
  });
}

// FAB
if (el.fabBtn) el.fabBtn.addEventListener("click", () => switchTab("add"));

// Settings
el.settingsBtn.addEventListener("click", openSettings);
document
  .querySelectorAll('[data-action="close-settings"]')
  .forEach((btn) => btn.addEventListener("click", closeSettings));

// Audit log "Load more" button
const loadMoreAuditBtn = document.querySelector("#loadMoreAuditBtn");
if (loadMoreAuditBtn) loadMoreAuditBtn.addEventListener("click", () => renderAuditLog(true));

// Default account setting
const defaultAccountSelect = document.querySelector("#defaultAccountSelect");
if (defaultAccountSelect) {
  defaultAccountSelect.addEventListener("change", async () => {
    const val = defaultAccountSelect.value;
    defaultAccountId = val || null;
    await putSetting("defaultAccountId", val || null);
    populateAccountDropdowns();
    showToast(
      val ? `Default account set to ${defaultAccountSelect.selectedOptions[0].textContent}` : "Default account cleared."
    );
  });
}

// Display name setting
const saveNameBtn = document.querySelector("#saveNameBtn");
const displayNameInput = document.querySelector("#displayNameInput");
if (saveNameBtn && displayNameInput) {
  displayNameInput.addEventListener("input", () => {
    displayNameInput.dataset.touched = "1";
  });
  displayNameInput.addEventListener("keydown", (e) => {
    if (e.key === "Enter") {
      e.preventDefault();
      saveUserName(displayNameInput.value);
    }
  });
  saveNameBtn.addEventListener("click", () => saveUserName(displayNameInput.value));
}

// Transaction form
if (el.transactionForm) el.transactionForm.addEventListener("submit", handleTransactionSubmit);
if (el.txAmount)
  el.txAmount.addEventListener("input", () => {
    if (Number(el.txAmount.value) > 0)
      clearFieldError(document.getElementById("txAmountGroup"), document.getElementById("txAmountError"));
  });
if (el.txDescription)
  el.txDescription.addEventListener("input", () => {
    if (el.txDescription.value.trim())
      clearFieldError(document.getElementById("txDescriptionField"), document.getElementById("txDescriptionError"));
  });
if (el.txAccount)
  el.txAccount.addEventListener("change", () => {
    if (el.txAccount.value)
      clearFieldError(document.getElementById("txSingleAccountGroup"), document.getElementById("txAccountError"));
  });
if (el.txFromAccount)
  el.txFromAccount.addEventListener("change", () => {
    if (el.txFromAccount.value)
      clearFieldError(document.getElementById("txFromAccountField"), document.getElementById("txFromAccountError"));
  });
if (el.txToAccount)
  el.txToAccount.addEventListener("change", () => {
    if (el.txToAccount.value)
      clearFieldError(document.getElementById("txToAccountField"), document.getElementById("txToAccountError"));
  });
if (el.incomeThisMonth)
  el.incomeThisMonth.addEventListener("click", () => {
    el.incomeThisMonth.classList.add("income-pill--active");
    if (el.incomeNextMonth) el.incomeNextMonth.classList.remove("income-pill--active");
  });
if (el.incomeNextMonth)
  el.incomeNextMonth.addEventListener("click", () => {
    el.incomeNextMonth.classList.add("income-pill--active");
    if (el.incomeThisMonth) el.incomeThisMonth.classList.remove("income-pill--active");
  });

// Chat income month pill handlers
const chatIncThis = document.querySelector("#chatIncomeThisMonth");
const chatIncNext = document.querySelector("#chatIncomeNextMonth");
if (chatIncThis)
  chatIncThis.addEventListener("click", () => {
    chatIncThis.classList.add("chat-income-pill--active");
    if (chatIncNext) chatIncNext.classList.remove("chat-income-pill--active");
  });
if (chatIncNext)
  chatIncNext.addEventListener("click", () => {
    chatIncNext.classList.add("chat-income-pill--active");
    if (chatIncThis) chatIncThis.classList.remove("chat-income-pill--active");
  });

if (el.accountNameInput)
  el.accountNameInput.addEventListener("input", () => {
    if (el.accountNameInput.value.trim())
      clearFieldError(el.accountNameInput.closest(".form-field"), document.getElementById("accountNameError"));
  });
if (el.budgetAmount)
  el.budgetAmount.addEventListener("input", () => {
    if (Number(el.budgetAmount.value) > 0)
      clearFieldError(el.budgetAmount.closest(".form-field"), document.getElementById("budgetAmountError"));
  });
if (el.txTypeDebit) el.txTypeDebit.addEventListener("click", () => setTxType("debit"));
if (el.txTypeCredit) el.txTypeCredit.addEventListener("click", () => setTxType("credit"));
if (el.txTypeTransfer) el.txTypeTransfer.addEventListener("click", () => setTxType("transfer"));
if (el.txDescription) {
  el.txDescription.addEventListener("input", () => {
    if (el.txCategory && getSelectedTxType() !== "transfer") {
      el.txCategory.value = suggestCategory(el.txDescription.value);
    }
  });
}

// Quick-add
const quickAddSubmit = document.querySelector('[data-action="quick-add-submit"]');
if (quickAddSubmit) quickAddSubmit.addEventListener("click", handleQuickAdd);
if (el.quickAddInput) {
  el.quickAddInput.addEventListener("keydown", (e) => {
    if (e.key === "Enter") handleQuickAdd();
  });
  el.quickAddInput.addEventListener("input", () => {
    const preview = document.querySelector("#quickAddPreview");
    if (!preview) return;
    const text = el.quickAddInput.value.trim();
    if (!text || text.length < 3) {
      preview.classList.add("hidden");
      return;
    }
    const parsed = parseExpense(text);
    if (parsed.valid) {
      preview.classList.remove("hidden");
      preview.innerHTML = `<strong>${escapeHtml(parsed.description)}</strong> &mdash; ${escapeHtml(formatMoney(parsed.amount))} &bull; ${escapeHtml(parsed.category)} &bull; ${escapeHtml(parsed.type === "income" ? "Income" : "Expense")}`;
    } else {
      preview.classList.add("hidden");
    }
  });
}

// Quick-add chips
document.querySelectorAll(".quick-chip").forEach((chip) => {
  chip.addEventListener("click", () => {
    el.quickAddInput.value = chip.dataset.quicktext;
    el.quickAddInput.focus();
    el.quickAddInput.dispatchEvent(new Event("input"));
  });
});

// ── Receipt Scanner ──────────────────────────────────────────────────────────
const scanReceiptBtn = document.querySelector("#scanReceiptBtn");
const uploadReceiptBtn = document.querySelector("#uploadReceiptBtn");
const receiptCameraInput = document.querySelector("#receiptCameraInput");
const receiptFileInput = document.querySelector("#receiptFileInput");
const scanProgress = document.querySelector("#scanProgress");
const scanResult = document.querySelector("#scanResult");
const scanSaveBtn = document.querySelector("#scanSaveBtn");
const scanDiscardBtn = document.querySelector("#scanDiscardBtn");

if (scanReceiptBtn) scanReceiptBtn.addEventListener("click", () => receiptCameraInput.click());
if (uploadReceiptBtn) uploadReceiptBtn.addEventListener("click", () => receiptFileInput.click());

async function handleReceiptFile(file) {
  if (!file || !file.type.startsWith("image/")) {
    showToast("Please select a valid image file.");
    return;
  }

  scanProgress.classList.remove("hidden");
  scanResult.classList.add("hidden");
  const progressFill = document.querySelector("#scanProgressFill");
  const progressLabel = document.querySelector("#scanProgressLabel");
  if (progressFill) progressFill.style.width = "2%";
  if (progressLabel) progressLabel.textContent = "Preparing image...";

  try {
    const receiptModule = await import("./receipt-scanner.js");
    const result = await receiptModule.scanReceipt(file);

    clearTimeout(handleReceiptFile.workerTimer);
    handleReceiptFile.workerTimer = setTimeout(() => receiptModule.terminateWorker(), 60000);

    scanProgress.classList.add("hidden");

    if (!result.valid) {
      showToast("Could not extract amount from receipt. Try entering manually.");
      return;
    }

    // Populate result fields
    document.querySelector("#scanAmount").value = result.amount || "";
    document.querySelector("#scanMerchant").value = result.description || "";
    document.querySelector("#scanCategory").value = result.category || "Other";
    document.querySelector("#scanDate").value = result.dateKey || localDateKey();
    document.querySelector("#scanRawText").textContent = result.rawText || "";

    // Populate account dropdown
    const scanAccountSelect = document.querySelector("#scanAccount");
    if (scanAccountSelect) {
      const activeAccounts = cachedAccounts.filter((a) => !a.archived);
      scanAccountSelect.innerHTML = '<option value="">Select account</option>';
      for (const a of activeAccounts) {
        const opt = document.createElement("option");
        opt.value = a.id;
        opt.textContent = a.name;
        scanAccountSelect.appendChild(opt);
      }
      if (defaultAccountId) scanAccountSelect.value = defaultAccountId;
      else if (activeAccounts.length === 1) scanAccountSelect.value = activeAccounts[0].id;
    }

    // Confidence badge
    const confidenceBadge = document.querySelector("#scanConfidence");
    if (confidenceBadge) {
      if (result.confidence >= 70) {
        confidenceBadge.textContent = "High confidence";
        confidenceBadge.classList.remove("low");
      } else {
        confidenceBadge.textContent = "Please verify";
        confidenceBadge.classList.add("low");
      }
    }

    scanResult.classList.remove("hidden");
  } catch (err) {
    scanProgress.classList.add("hidden");
    showToast("Receipt scan failed: " + (err.message || "Unknown error"));
  }
}

if (receiptCameraInput)
  receiptCameraInput.addEventListener("change", (e) => {
    const file = e.target.files[0];
    if (file) handleReceiptFile(file);
    receiptCameraInput.value = "";
  });

if (receiptFileInput)
  receiptFileInput.addEventListener("change", (e) => {
    const file = e.target.files[0];
    if (file) handleReceiptFile(file);
    receiptFileInput.value = "";
  });

if (scanSaveBtn)
  scanSaveBtn.addEventListener("click", async () => {
    const amount = Number(document.querySelector("#scanAmount").value);
    const description = document.querySelector("#scanMerchant").value.trim();
    const category = document.querySelector("#scanCategory").value;
    const dateKey = document.querySelector("#scanDate").value || localDateKey();
    const accountId = document.querySelector("#scanAccount").value;

    if (!amount || amount <= 0) {
      showToast("Please enter a valid amount.");
      return;
    }
    if (!accountId) {
      showToast("Please select an account.");
      return;
    }

    const now = new Date().toISOString();
    const transaction = {
      id: crypto.randomUUID(),
      type: "debit",
      amount,
      accountId,
      fromAccountId: accountId,
      toAccountId: null,
      category: category || "Other",
      description: description || "Receipt scan",
      dateKey,
      occurredAt: `${dateKey}T${new Date().toISOString().slice(11, 23)}Z`,
      createdAt: now,
      updatedAt: now,
      deleted: false,
      syncStatus: "pending",
      lastSyncError: "",
    };

    await putExpense(transaction);
    logAudit("expense", transaction.id, "create", null, transaction);
    scanResult.classList.add("hidden");
    await refreshUI();
    showToast(`Saved: ${formatMoney(amount)} — ${description || category}`, "success");
    syncPendingRecords();
  });

if (scanDiscardBtn)
  scanDiscardBtn.addEventListener("click", () => {
    scanResult.classList.add("hidden");
  });

// History filters
function resetAndRenderHistory() {
  historyDisplayCount = historyPageSize;
  renderHistory();
}
if (el.searchInput) el.searchInput.addEventListener("input", debounce(resetAndRenderHistory, 250));
if (el.typeFilter) el.typeFilter.addEventListener("change", resetAndRenderHistory);
if (el.accountFilter) el.accountFilter.addEventListener("change", resetAndRenderHistory);
if (el.dateRangeStart) el.dateRangeStart.addEventListener("change", resetAndRenderHistory);
if (el.dateRangeEnd) el.dateRangeEnd.addEventListener("change", resetAndRenderHistory);
if (el.amountMin) el.amountMin.addEventListener("change", resetAndRenderHistory);
if (el.amountMax) el.amountMax.addEventListener("change", resetAndRenderHistory);

// Filter sheet (mobile)
if (el.filterSheetBtn) el.filterSheetBtn.addEventListener("click", openFilterSheet);
document
  .querySelectorAll('[data-action="close-filter-sheet"]')
  .forEach((btn) => btn.addEventListener("click", closeFilterSheet));
document
  .querySelectorAll('[data-action="apply-filters"]')
  .forEach((btn) => btn.addEventListener("click", applyMobileFilters));
document.querySelectorAll('[data-action="clear-filters"]').forEach((btn) =>
  btn.addEventListener("click", () => {
    document.querySelectorAll("#filterSheet input, #filterSheet select").forEach((input) => {
      if (input.type === "search" || input.type === "text" || input.type === "number" || input.type === "date")
        input.value = "";
      else if (input.tagName === "SELECT") input.selectedIndex = 0;
    });
    if (el.searchInput) el.searchInput.value = "";
    if (el.typeFilter) el.typeFilter.value = "all";
    if (el.accountFilter) el.accountFilter.value = "all";
    if (el.dateRangeStart) el.dateRangeStart.value = "";
    if (el.dateRangeEnd) el.dateRangeEnd.value = "";
    if (el.amountMin) el.amountMin.value = "";
    if (el.amountMax) el.amountMax.value = "";
    resetAndRenderHistory();
    closeFilterSheet();
  })
);

// View all history from dashboard
document
  .querySelectorAll('[data-action="view-all-history"]')
  .forEach((btn) => btn.addEventListener("click", () => switchTab("history")));

// View category breakdown → Insights tab
document
  .querySelectorAll('[data-action="view-insights"]')
  .forEach((btn) => btn.addEventListener("click", () => switchTab("insights")));

// View accounts from dashboard summary card (legacy fallback)
document
  .querySelectorAll('[data-action="view-accounts"]')
  .forEach((btn) => btn.addEventListener("click", () => switchTab("accounts")));

// Note: data-action="open-accounts-sheet" handled above in widget system

// Export/Import
if (el.exportCsvBtn) el.exportCsvBtn.addEventListener("click", exportCsv);
if (el.exportJsonBtn) el.exportJsonBtn.addEventListener("click", exportJson);
if (el.syncNowBtn)
  el.syncNowBtn.addEventListener("click", async () => {
    await syncPendingRecords();
    showToast(navigator.onLine ? "Sync completed." : "Still offline.");
  });
if (el.importJsonInput)
  el.importJsonInput.addEventListener("change", (event) => {
    const [file] = event.target.files;
    if (file) importJson(file);
  });

// History item actions (edit/delete + load more)
if (el.historyList)
  el.historyList.addEventListener("click", (event) => {
    // Unlock private entries card
    const privateCard = event.target.closest("[data-action='unlock-private']");
    if (privateCard) {
      unlockPrivateEntries();
      return;
    }
    const loadMore = event.target.closest("#historyLoadMoreBtn");
    if (loadMore) {
      historyDisplayCount += historyPageSize;
      renderHistory();
      return;
    }
    const button = event.target.closest("button[data-action]");
    if (!button) return;
    const item = button.closest(".history-item");
    const id = item?.dataset.id;
    if (!id) return;
    if (button.dataset.action === "toggle-private") togglePrivateFlag(id);
    if (button.dataset.action === "edit") editExpense(id);
    if (button.dataset.action === "delete") deleteExpense(id);
  });

// Recent transactions actions
if (el.recentTransactions)
  el.recentTransactions.addEventListener("click", (event) => {
    const button = event.target.closest("button[data-action]");
    if (!button) return;
    const item = button.closest(".history-item");
    const id = item?.dataset.id;
    if (!id) return;
    if (button.dataset.action === "edit") editExpense(id);
    if (button.dataset.action === "delete") deleteExpense(id);
  });

// Recurring transactions actions
const recurringList = document.querySelector("#recurringList");
if (recurringList) {
  recurringList.addEventListener("click", async (event) => {
    const btn = event.target.closest("button[data-action]");
    if (!btn) return;
    const item = btn.closest(".recurring-item");
    const id = item?.dataset.recurringId;
    if (!id) return;
    const action = btn.dataset.action;

    const recurring = cachedRecurring.find((r) => r.id === id);
    if (!recurring) return;

    if (action === "pause-recurring") {
      recurring.paused = true;
      await putRecurring(recurring);
      showToast("Recurring paused.");
    } else if (action === "resume-recurring") {
      recurring.paused = false;
      await putRecurring(recurring);
      showToast("Recurring resumed.");
    } else if (action === "delete-recurring") {
      const ok = await showConfirm(
        "Delete Recurring",
        `Delete "${recurring.description || recurring.category}" recurring transaction?`
      );
      if (!ok) return;
      recurring.deleted = true;
      await putRecurring(recurring);
      showToast("Recurring deleted.");
    }

    cachedRecurring = await getAllRecurring();
    renderRecurring();
  });
}

// Account actions
if (el.accountsList)
  el.accountsList.addEventListener("click", (event) => {
    const button = event.target.closest("button[data-action]");
    const card = event.target.closest(".account-card");
    const accountId = card?.dataset.accountId;
    if (!accountId) return;
    if (!button) {
      openAccountActivityModal(accountId);
      return;
    }
    const action = button.dataset.action;
    if (action === "view-activity") openAccountActivityModal(accountId);
    else if (action === "edit-account") openEditAccountModal(accountId);
    else if (action === "edit-balance") openEditBalanceModal(accountId);
  });

el.addAccountBtn.addEventListener("click", openAddAccountModal);
el.saveAccountBtn.addEventListener("click", saveAccount);
el.editOpeningBalanceBtn.addEventListener("click", () => {
  closeModal(el.accountModal);
  if (editingAccountId) openEditOpeningBalanceModal(editingAccountId);
});
el.saveBalanceBtn.addEventListener("click", saveBalanceAdjustment);
el.saveOpeningBalanceBtn.addEventListener("click", saveOpeningBalance);
el.createAdjustmentInsteadBtn.addEventListener("click", () => {
  const id = adjustmentTargetAccountId;
  closeModal(el.editOpeningBalanceModal);
  openEditBalanceModal(id);
});
el.activityEditDetailsBtn.addEventListener("click", () => {
  closeModal(el.accountActivityModal);
  openEditAccountModal(activityViewAccountId);
});
el.activityEditBalanceBtn.addEventListener("click", () => {
  closeModal(el.accountActivityModal);
  openEditBalanceModal(activityViewAccountId);
});
document.getElementById("chatBackBtn").addEventListener("click", () => {
  closeModal(el.accountActivityModal);
});

// Chat send button & input
const chatSendBtn = document.querySelector("#chatSendBtn");
const chatInput = document.querySelector("#chatInput");
if (chatSendBtn) chatSendBtn.addEventListener("click", handleChatSend);
if (chatInput) {
  chatInput.addEventListener("input", () => {
    chatInput.style.height = "auto";
    chatInput.style.height = Math.min(chatInput.scrollHeight, 120) + "px";
    updateChatParsePreview(chatInput.value);
  });
  // Enter creates a new line (default textarea behavior) — send via button only
}

// Chat type chips (Spent / Received)
document.querySelectorAll(".chat-chip").forEach((chip) => {
  chip.addEventListener("click", () => {
    const type = chip.dataset.chatType;
    chatForceType = chatForceType === type ? null : type;
    updateChatTypeIndicator();
    const input = document.querySelector("#chatInput");
    if (input) input.focus();
  });
});

// Chat bubble click → show Edit/Delete actions
const accountActivityList = document.querySelector("#accountActivityList");
if (accountActivityList) {
  accountActivityList.addEventListener("click", (event) => {
    const actionBtn = event.target.closest(".chat-bubble-action-btn");
    if (actionBtn) {
      const bubble = actionBtn.closest(".chat-bubble");
      const id = bubble?.dataset.id;
      if (!id) return;
      if (actionBtn.dataset.action === "toggle-private") {
        togglePrivateFlag(id);
      } else if (actionBtn.dataset.action === "edit") {
        editExpense(id);
      } else if (actionBtn.dataset.action === "delete") {
        deleteExpense(id).then(() => {
          renderAccountActivity(activityViewAccountId);
          const balance = getAccountBalance(activityViewAccountId);
          el.accountActivityBalance.textContent = formatMoney(balance);
        });
      }
      return;
    }

    const bubble = event.target.closest(".chat-bubble[data-id]");
    if (!bubble) return;

    // If it's a private locked bubble, unlock first
    if (bubble.classList.contains("chat-bubble--private")) {
      unlockPrivateEntries();
      return;
    }

    // Remove actions from all other bubbles
    accountActivityList.querySelectorAll(".chat-bubble-actions").forEach((el) => el.remove());
    accountActivityList
      .querySelectorAll(".chat-bubble--active")
      .forEach((el) => el.classList.remove("chat-bubble--active"));

    // Add action buttons to this bubble
    bubble.classList.add("chat-bubble--active");
    const txId = bubble.dataset.id;
    const tx = cachedExpenses.find((e) => e.id === txId);
    const privLabel = tx?.isPrivate ? "🔓 Unprivate" : "🔒 Private";
    const actions = document.createElement("div");
    actions.className = "chat-bubble-actions";
    actions.innerHTML = `
      <button type="button" class="chat-bubble-action-btn chat-bubble-action-btn--private" data-action="toggle-private">
        ${privLabel}
      </button>
      <button type="button" class="chat-bubble-action-btn chat-bubble-action-btn--edit" data-action="edit">Edit</button>
      <button type="button" class="chat-bubble-action-btn chat-bubble-action-btn--delete" data-action="delete">Delete</button>
    `;
    bubble.appendChild(actions);
  });
}

// ── Chat Search (WhatsApp-style with navigation) ──────────────────────────
const chatSearchToggleBtn = document.querySelector("#chatSearchToggleBtn");
const chatSearchBar = document.querySelector("#chatSearchBar");
const chatSearchInput = document.querySelector("#chatSearchInput");
const chatSearchCloseBtn = document.querySelector("#chatSearchCloseBtn");
const chatSearchResults = document.querySelector("#chatSearchResults");
const chatSearchCount = document.querySelector("#chatSearchCount");
const chatSearchDate = document.querySelector("#chatSearchDate");
const chatSearchUp = document.querySelector("#chatSearchUp");
const chatSearchDown = document.querySelector("#chatSearchDown");

let searchMatches = [];
let searchActiveIdx = -1;

function openChatSearch() {
  if (!chatSearchBar) return;
  chatSearchBar.classList.remove("hidden");
  if (chatSearchInput) { chatSearchInput.value = ""; chatSearchInput.focus(); }
  clearChatSearch();
}

function closeChatSearch() {
  if (chatSearchBar) chatSearchBar.classList.add("hidden");
  if (chatSearchInput) chatSearchInput.value = "";
  clearChatSearch();
}

function clearChatSearch() {
  const list = document.querySelector("#accountActivityList");
  if (!list) return;
  list.querySelectorAll(".chat-bubble").forEach((b) => {
    b.classList.remove("chat-bubble--hidden", "chat-bubble--highlight", "chat-bubble--active-match");
    // Remove highlight marks
    b.querySelectorAll("mark.chat-search-mark").forEach((m) => m.replaceWith(m.textContent));
  });
  list.querySelectorAll(".chat-date-divider").forEach((d) => d.classList.remove("hidden"));
  list.querySelectorAll(".chat-day-total").forEach((d) => d.classList.remove("hidden"));
  searchMatches = [];
  searchActiveIdx = -1;
  if (chatSearchResults) chatSearchResults.classList.add("hidden");
}

function highlightTextInNode(el, query) {
  // Walk text nodes and wrap matches in <mark>
  const walker = document.createTreeWalker(el, NodeFilter.SHOW_TEXT, null);
  const nodes = [];
  while (walker.nextNode()) nodes.push(walker.currentNode);

  for (const node of nodes) {
    const idx = node.textContent.toLowerCase().indexOf(query);
    if (idx === -1) continue;
    const before = node.textContent.slice(0, idx);
    const match = node.textContent.slice(idx, idx + query.length);
    const after = node.textContent.slice(idx + query.length);
    const mark = document.createElement("mark");
    mark.className = "chat-search-mark";
    mark.textContent = match;
    const frag = document.createDocumentFragment();
    if (before) frag.appendChild(document.createTextNode(before));
    frag.appendChild(mark);
    if (after) frag.appendChild(document.createTextNode(after));
    node.parentNode.replaceChild(frag, node);
  }
}

function getDateForBubble(bubble) {
  // Walk backwards from bubble to find nearest date divider
  let el = bubble.previousElementSibling;
  while (el) {
    if (el.classList.contains("chat-date-divider")) return el.textContent.trim();
    el = el.previousElementSibling;
  }
  return "";
}

function filterChatBubbles(query) {
  const list = document.querySelector("#accountActivityList");
  if (!list) return;

  // Reset previous highlights
  list.querySelectorAll("mark.chat-search-mark").forEach((m) => m.replaceWith(m.textContent));
  list.querySelectorAll(".chat-bubble").forEach((b) => {
    b.classList.remove("chat-bubble--hidden", "chat-bubble--highlight", "chat-bubble--active-match");
  });
  list.querySelectorAll(".chat-date-divider, .chat-day-total").forEach((d) => d.classList.remove("hidden"));

  searchMatches = [];
  searchActiveIdx = -1;

  if (!query) {
    if (chatSearchResults) chatSearchResults.classList.add("hidden");
    return;
  }

  const bubbles = list.querySelectorAll(".chat-bubble[data-searchtext]");

  bubbles.forEach((b) => {
    const text = b.dataset.searchtext || "";
    if (text.includes(query)) {
      b.classList.remove("chat-bubble--hidden");
      b.classList.add("chat-bubble--highlight");
      highlightTextInNode(b.querySelector(".chat-bubble__desc") || b, query);
      highlightTextInNode(b.querySelector(".chat-bubble__amount") || b, query);
      searchMatches.push(b);
    } else {
      b.classList.add("chat-bubble--hidden");
    }
  });

  // Hide dividers & day totals that have no visible bubbles nearby
  list.querySelectorAll(".chat-date-divider").forEach((d) => {
    let next = d.nextElementSibling;
    let hasVisible = false;
    while (next && !next.classList.contains("chat-date-divider")) {
      if (next.classList.contains("chat-bubble") && !next.classList.contains("chat-bubble--hidden")) {
        hasVisible = true; break;
      }
      next = next.nextElementSibling;
    }
    if (!hasVisible) d.classList.add("hidden");
  });
  list.querySelectorAll(".chat-day-total").forEach((d) => {
    let prev = d.previousElementSibling;
    let hasVisible = false;
    while (prev && !prev.classList.contains("chat-date-divider")) {
      if (prev.classList.contains("chat-bubble") && !prev.classList.contains("chat-bubble--hidden")) {
        hasVisible = true; break;
      }
      prev = prev.previousElementSibling;
    }
    if (!hasVisible) d.classList.add("hidden");
  });

  // Update results UI
  if (chatSearchResults && chatSearchCount) {
    if (searchMatches.length > 0) {
      chatSearchResults.classList.remove("hidden");
      searchActiveIdx = 0;
      navigateToMatch(0);
    } else {
      chatSearchResults.classList.remove("hidden");
      chatSearchCount.textContent = "No results";
      if (chatSearchDate) chatSearchDate.textContent = "";
    }
  }
}

function navigateToMatch(idx) {
  if (!searchMatches.length) return;
  // Clamp
  if (idx < 0) idx = searchMatches.length - 1;
  if (idx >= searchMatches.length) idx = 0;
  searchActiveIdx = idx;

  // Remove previous active
  searchMatches.forEach((b) => b.classList.remove("chat-bubble--active-match"));

  // Set active
  const active = searchMatches[idx];
  active.classList.add("chat-bubble--active-match");
  active.scrollIntoView({ behavior: "smooth", block: "center" });

  // Update counter
  if (chatSearchCount) chatSearchCount.textContent = `${idx + 1} of ${searchMatches.length}`;
  if (chatSearchDate) chatSearchDate.textContent = getDateForBubble(active);
}

if (chatSearchToggleBtn) {
  chatSearchToggleBtn.addEventListener("click", () => {
    if (chatSearchBar && !chatSearchBar.classList.contains("hidden")) closeChatSearch();
    else openChatSearch();
  });
}

if (chatSearchCloseBtn) chatSearchCloseBtn.addEventListener("click", closeChatSearch);

if (chatSearchInput) {
  chatSearchInput.addEventListener("input", debounce(() => {
    filterChatBubbles(chatSearchInput.value.trim().toLowerCase());
  }, 200));
  // Enter = next, Shift+Enter = prev
  chatSearchInput.addEventListener("keydown", (e) => {
    if (e.key === "Enter" && searchMatches.length) {
      e.preventDefault();
      navigateToMatch(e.shiftKey ? searchActiveIdx - 1 : searchActiveIdx + 1);
    }
    if (e.key === "Escape") closeChatSearch();
  });
}

if (chatSearchUp) chatSearchUp.addEventListener("click", () => navigateToMatch(searchActiveIdx - 1));
if (chatSearchDown) chatSearchDown.addEventListener("click", () => navigateToMatch(searchActiveIdx + 1));

// Edit transaction modal
const editTxSaveBtn = document.querySelector("#saveEditTxBtn");
if (editTxSaveBtn) editTxSaveBtn.addEventListener("click", saveEditedTransaction);

// Budget
if (el.addBudgetBtn) el.addBudgetBtn.addEventListener("click", openBudgetModal);
if (el.saveBudgetBtn) el.saveBudgetBtn.addEventListener("click", saveBudget);
if (el.budgetList)
  el.budgetList.addEventListener("click", (event) => {
    const btn = event.target.closest('[data-action="delete-budget"]');
    if (btn) handleDeleteBudget(btn.dataset.budgetId);
  });

// Confirm modal
el.confirmYes.addEventListener("click", handleConfirmYes);
el.confirmNo.addEventListener("click", handleConfirmNo);

// Onboarding
document
  .querySelectorAll('[data-action="onboarding-next"]')
  .forEach((btn) => btn.addEventListener("click", () => showOnboardingStep(2)));
document
  .querySelectorAll('[data-action="onboarding-skip"]')
  .forEach((btn) => btn.addEventListener("click", dismissOnboarding));
document
  .querySelectorAll('[data-action="onboarding-create-account"]')
  .forEach((btn) => btn.addEventListener("click", onboardingCreateAccount));
document
  .querySelectorAll('[data-action="onboarding-finish"]')
  .forEach((btn) => btn.addEventListener("click", dismissOnboarding));

// Close modals only via close-button
document.addEventListener("click", (event) => {
  const closeBtn = event.target.closest("[data-modal].modal-close-btn");
  if (closeBtn) {
    const modal = document.querySelector(`#${closeBtn.dataset.modal}`);
    if (modal) closeModal(modal);
  }
});

document.addEventListener("keydown", (event) => {
  if (event.key !== "Escape") return;
  if (el.settingsPanel.classList.contains("open")) closeSettings();
  if (el.filterSheet.classList.contains("open")) closeFilterSheet();
});

// ── Back navigation for account activity screen on mobile ───────────────────
window.addEventListener("popstate", (event) => {
  if (!el.accountActivityModal.classList.contains("hidden")) {
    closingFromPopstate = true;
    closeModal(el.accountActivityModal);
    closingFromPopstate = false;
  }
});

// ── Initialization ──────────────────────────────────────────────────────────
async function checkStorageQuota() {
  if (navigator.storage && navigator.storage.estimate) {
    try {
      const { usage, quota } = await navigator.storage.estimate();
      if (quota && usage / quota > 0.85) {
        showToast("Storage almost full. Consider exporting and clearing old data.");
      }
    } catch {}
  }
}

function initChartTooltips() {
  let tip = document.querySelector(".chart-tooltip");
  if (!tip) {
    tip = document.createElement("div");
    tip.className = "chart-tooltip";
    document.body.appendChild(tip);
  }
  let hideTimer;
  function show(text, x, y) {
    clearTimeout(hideTimer);
    tip.textContent = text;
    tip.classList.add("chart-tooltip--visible");
    const rect = tip.getBoundingClientRect();
    const left = Math.min(x - rect.width / 2, window.innerWidth - rect.width - 8);
    tip.style.left = `${Math.max(8, left)}px`;
    tip.style.top = `${y - rect.height - 10}px`;
  }
  function hide() {
    hideTimer = setTimeout(() => tip.classList.remove("chart-tooltip--visible"), 120);
  }
  document.addEventListener("pointerover", (e) => {
    const target = e.target.closest("[data-tooltip], .donut-segment, .daily-bar, .line-chart__dot, .ie-bar__bar");
    if (!target) return;
    const title = target.querySelector("title");
    const text = target.dataset.tooltip || (title ? title.textContent : "");
    if (!text) return;
    if (title) {
      target.dataset.tooltip = text;
      title.remove();
    }
    const r = target.getBoundingClientRect();
    show(text, r.left + r.width / 2, r.top);
  });
  document.addEventListener("pointerout", (e) => {
    if (e.target.closest("[data-tooltip], .donut-segment, .daily-bar, .line-chart__dot, .ie-bar__bar")) hide();
  });
  document.addEventListener(
    "touchstart",
    (e) => {
      const target = e.target.closest("[data-tooltip], .donut-segment, .daily-bar, .line-chart__dot, .ie-bar__bar");
      if (!target) {
        hide();
        return;
      }
      const text = target.dataset.tooltip;
      if (!text) return;
      const r = target.getBoundingClientRect();
      show(text, r.left + r.width / 2, r.top);
      clearTimeout(hideTimer);
      hideTimer = setTimeout(hide, 2000);
    },
    { passive: true }
  );
}

/**
 * Handle URL query params from manifest shortcuts and share targets.
 * - ?action=add → open the add transaction tab
 * - ?action=dashboard → go to dashboard
 * - ?action=accounts → go to accounts tab
 * - ?text=... → pre-fill the chat input with shared text (share target)
 */
function handleLaunchParams() {
  const params = new URLSearchParams(window.location.search);
  const action = params.get("action");
  const sharedText = params.get("text") || params.get("title") || "";

  if (action === "add") {
    switchTab("add");
  } else if (action === "dashboard") {
    switchTab("dashboard");
  } else if (action === "accounts") {
    switchTab("accounts");
  }

  // Share target: pre-fill the chat input with shared text
  if (sharedText) {
    const defaultAcct = cachedAccounts.find((a) => !a.archived);
    if (defaultAcct) {
      switchTab("accounts");
      // Open account activity modal so the chat input is visible
      setTimeout(() => {
        openAccountActivityModal(defaultAcct.id);
        setTimeout(() => {
          const chatInput = document.querySelector("#chatInput");
          if (chatInput) {
            chatInput.value = sharedText;
            chatInput.focus();
          }
        }, 200);
      }, 300);
    }
  }

  // Clean up URL to avoid re-triggering on refresh
  if (action || sharedText) {
    const cleanUrl = window.location.pathname;
    window.history.replaceState({}, "", cleanUrl);
  }
}

async function initialize() {
  initRippleEffect();
  initPageTransitions();
  initScrollHeader();
  // Stagger the static dashboard stat tiles on first load
  applyStagger(document.querySelector(".stats-grid"), ".stat-tile");
  // Pull-to-refresh: only triggers when at absolute top + deliberate pull
  initPullToRefresh(async () => {
    await refreshUI();
    showToast("Refreshed ✓", "success");
  });
  initSwipeNavigation(tabs, switchTab);
  initChartTooltips();
  initInsightsSubtabs();
  initYearWrapupListeners();
  initSmartStartListeners();
  initIncomeSheet();
  initWaterRotations();
  await initDarkMode();
  await loadDefaultAccount();
  await loadUserName();
  pruneOldAuditEntries();
  checkStorageQuota();
  setNetworkBadge();
  await restoreLastSynced();
  if (el.txDate) el.txDate.value = localDateKey();
  await restoreLastTab();
  await loadWidgetPreferences();

  // Load Fresh Start Mode preference
  const freshStartSaved = await getSetting("freshStartMode");
  freshStartEnabled = freshStartSaved !== false; // default true
  const freshStartToggleEl = document.querySelector("#freshStartToggle");
  if (freshStartToggleEl) freshStartToggleEl.checked = freshStartEnabled;

  await refreshUI();
  renderFreshStartBar();

  // Remove splash screen
  const splash = document.querySelector("#splashScreen");
  if (splash) splash.classList.add("hidden");

  // ── Handle manifest shortcuts & share target query params ──
  handleLaunchParams();

  if (!isFirebaseConfigured) {
    el.setupBanner.classList.remove("hidden");
    el.authScreen.classList.remove("hidden");
    el.signInBtn.disabled = true;
    el.createAccountBtn.disabled = true;
    showMessage(el.authMessage, "Complete Firebase configuration before signing in.", true);
    return;
  }

  onAuthStateChanged(auth, async (user) => {
    currentUser = user;
    if (user) {
      el.authScreen.classList.add("hidden");
      el.appScreen.classList.remove("hidden");
      showMessage(el.authMessage, "");

      // Show lock screen if app lock is enabled
      const lockEnabled = await isAppLockEnabled();
      appLockEnabledCache = lockEnabled;
      if (lockEnabled) {
        const ls = document.querySelector("#lockScreen");
        if (ls) {
          ls.classList.remove("hidden");
          document.body.classList.add("app-locked");
          attemptUnlock();
        }
      }

      startCloudListener(user);
      await processRecurringTransactions();
      await migrateExistingData();
      await refreshUI();
      await checkOnboarding();
      syncPendingRecords();
    } else {
      if (cloudUnsubscribe) {
        cloudUnsubscribe();
        cloudUnsubscribe = null;
      }
      el.appScreen.classList.add("hidden");
      el.authScreen.classList.remove("hidden");
      await refreshUI();
    }
  });
}

initialize().catch((error) => {
  reportError(error, "initialization");
  showToast("Application startup failed.", "error", 0, {
    onRetry: () => window.location.reload(),
    retryLabel: "Reload",
  });
});
