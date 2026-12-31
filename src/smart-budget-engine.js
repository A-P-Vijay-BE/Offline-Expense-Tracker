// ── Smart Budget Engine ───────────────────────────────────────────────────
// Auto-generates realistic category budgets from spending history.
// No manual setup needed — the app learns from the user's patterns.
//
// Algorithm:
//   1. Analyze last 2-3 months of spending per category
//   2. Compute weighted average (recent months weigh more)
//   3. Apply gentle improvement target (5% reduction)
//   4. Round to friendly numbers (nearest ₹100)
//   5. Add small buffer so budgets aren't punishingly tight
//
// Philosophy:
//   - Realistic > aspirational (budgets you can actually hit)
//   - Automatic > manual (zero effort from user)
//   - Editable > locked (user always has final say)

import { normalizeType } from "./balance-engine.js";

// ── Helpers ──────────────────────────────────────────────────────────────

function getMonthKey(dateKey) {
  return String(dateKey).slice(0, 7);
}

function getCurrentMonthKey() {
  const d = new Date();
  return `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, "0")}`;
}

function getPreviousMonthKeys(count = 3) {
  const keys = [];
  const now = new Date();
  for (let i = 1; i <= count; i++) {
    const d = new Date(now.getFullYear(), now.getMonth() - i, 1);
    keys.push(`${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, "0")}`);
  }
  return keys;
}

function roundToNearest(value, nearest = 100) {
  return Math.round(value / nearest) * nearest;
}

// ── Category Spending Analyzer ───────────────────────────────────────────

/**
 * Analyze category spending over recent months.
 *
 * @param {Array} expenses - all expenses
 * @param {number} monthsBack - how many months to analyze (default 3)
 * @returns {Map<string, { months: number[], avg: number, weightedAvg: number, trend: string }>}
 */
function analyzeCategorySpending(expenses, monthsBack = 3) {
  const debits = expenses.filter((e) => !e.deleted && normalizeType(e.type) === "debit");
  const monthKeys = getPreviousMonthKeys(monthsBack);
  const categories = new Map();

  // Collect spending per category per month
  for (const exp of debits) {
    const mk = getMonthKey(exp.dateKey);
    if (!monthKeys.includes(mk)) continue;

    const cat = exp.category || "Other";
    if (!categories.has(cat)) {
      categories.set(cat, { monthTotals: new Map(), months: [] });
    }
    const entry = categories.get(cat);
    entry.monthTotals.set(mk, (entry.monthTotals.get(mk) || 0) + Number(exp.amount || 0));
  }

  // Compute averages and trends
  const result = new Map();
  // Weights: most recent month = 3, middle = 2, oldest = 1
  const weights = [3, 2, 1].slice(0, monthsBack);
  const totalWeight = weights.reduce((s, w) => s + w, 0);

  for (const [cat, data] of categories) {
    const monthAmounts = monthKeys.map((mk) => data.monthTotals.get(mk) || 0);
    const activeMonths = monthAmounts.filter((a) => a > 0);

    if (activeMonths.length === 0) continue;

    // Simple average
    const avg = activeMonths.reduce((s, v) => s + v, 0) / activeMonths.length;

    // Weighted average (recent months weigh more)
    let weightedSum = 0;
    let usedWeight = 0;
    monthAmounts.forEach((amount, i) => {
      if (amount > 0) {
        weightedSum += amount * weights[i];
        usedWeight += weights[i];
      }
    });
    const weightedAvg = usedWeight > 0 ? weightedSum / usedWeight : avg;

    // Trend detection (comparing most recent to average)
    const recent = monthAmounts[0] || 0;
    let trend = "stable";
    if (recent > 0 && avg > 0) {
      const change = (recent - avg) / avg;
      if (change > 0.15) trend = "rising";
      else if (change < -0.15) trend = "falling";
    }

    result.set(cat, {
      months: monthAmounts,
      avg: Math.round(avg),
      weightedAvg: Math.round(weightedAvg),
      trend,
      activeMonths: activeMonths.length,
    });
  }

  return result;
}

// ── Smart Budget Generator ───────────────────────────────────────────────

/**
 * Generate smart budget suggestions for the upcoming month.
 *
 * @param {Array} expenses - all expenses from DB
 * @param {Array} existingBudgets - current manually set budgets
 * @param {object} [options]
 * @param {number} [options.improvementRate] - target reduction (0.05 = 5%)
 * @param {number} [options.bufferRate] - safety buffer (0.05 = 5%)
 * @param {number} [options.minBudget] - minimum budget amount
 * @param {number} [options.monthsBack] - months to analyze
 * @returns {{ suggestions: Array, hasEnoughData: boolean, monthsAnalyzed: number, totalSuggested: number }}
 */
export function generateSmartBudgets(expenses, existingBudgets = [], options = {}) {
  const {
    improvementRate = 0.05,  // 5% gentle reduction target
    bufferRate = 0.05,       // 5% buffer so it's not too tight
    minBudget = 500,         // Minimum budget ₹500
    monthsBack = 3,          // Analyze last 3 months
  } = options;

  const analysis = analyzeCategorySpending(expenses, monthsBack);

  if (analysis.size < 1) {
    return { suggestions: [], hasEnoughData: false, monthsAnalyzed: 0, totalSuggested: 0 };
  }

  // Count how many months of data we have
  const monthsWithData = new Set();
  const debits = expenses.filter((e) => !e.deleted && normalizeType(e.type) === "debit");
  const monthKeys = getPreviousMonthKeys(monthsBack);
  for (const exp of debits) {
    const mk = getMonthKey(exp.dateKey);
    if (monthKeys.includes(mk)) monthsWithData.add(mk);
  }

  // Build existing budget lookup
  const existingMap = new Map();
  for (const b of existingBudgets) {
    existingMap.set(b.category, Number(b.amount || 0));
  }

  const suggestions = [];

  for (const [category, data] of analysis) {
    const { weightedAvg, trend, activeMonths } = data;

    // Calculate smart budget
    let suggested = weightedAvg;

    // Apply improvement target (reduce by 5%)
    suggested = suggested * (1 - improvementRate);

    // But add buffer so it's realistic (not punishing)
    suggested = suggested * (1 + bufferRate);

    // If trend is rising, don't cut too aggressively — use current level
    if (trend === "rising") {
      suggested = Math.max(suggested, weightedAvg * 0.95);
    }

    // If trend is falling, the user is already doing great — reward with lower budget
    if (trend === "falling") {
      suggested = Math.min(suggested, weightedAvg * 0.95);
    }

    // Round to nearest ₹100
    suggested = roundToNearest(suggested, 100);

    // Ensure minimum
    suggested = Math.max(suggested, minBudget);

    // Check if manually set budget already exists
    const existing = existingMap.get(category);
    const isManuallySet = existing !== undefined && existing > 0;

    suggestions.push({
      category,
      suggestedAmount: suggested,
      currentSpendAvg: data.avg,
      weightedAvg: data.weightedAvg,
      trend,
      activeMonths,
      existingBudget: existing || 0,
      isManuallySet,
      savingsPotential: Math.max(0, data.weightedAvg - suggested),
    });
  }

  // Sort by spending amount (highest first)
  suggestions.sort((a, b) => b.weightedAvg - a.weightedAvg);

  const totalSuggested = suggestions.reduce((s, b) => s + b.suggestedAmount, 0);

  return {
    suggestions,
    hasEnoughData: monthsWithData.size >= 1,
    monthsAnalyzed: monthsWithData.size,
    totalSuggested,
  };
}

/**
 * Apply smart budgets — saves them to the database.
 *
 * @param {Array} suggestions - from generateSmartBudgets()
 * @param {Function} putBudgetFn - the putBudget function from local-db
 * @param {Array} existingBudgets - current budgets in DB
 * @param {object} [options]
 * @param {boolean} [options.overwriteExisting] - replace manually set budgets
 * @returns {{ applied: number, skipped: number, budgets: Array }}
 */
export async function applySmartBudgets(suggestions, putBudgetFn, existingBudgets = [], options = {}) {
  const { overwriteExisting = false } = options;

  const existingMap = new Map();
  for (const b of existingBudgets) {
    existingMap.set(b.category, b);
  }

  let applied = 0;
  let skipped = 0;
  const budgets = [];

  for (const suggestion of suggestions) {
    const existing = existingMap.get(suggestion.category);

    // Skip manually set budgets unless overwrite is requested
    if (existing && suggestion.isManuallySet && !overwriteExisting) {
      skipped++;
      continue;
    }

    const budget = {
      id: existing ? existing.id : crypto.randomUUID(),
      category: suggestion.category,
      amount: suggestion.suggestedAmount,
      monthKey: "all",
      autoGenerated: true,
      createdAt: existing?.createdAt || new Date().toISOString(),
      updatedAt: new Date().toISOString(),
    };

    await putBudgetFn(budget);
    budgets.push(budget);
    applied++;
  }

  return { applied, skipped, budgets };
}

// ── Budget Compassion Engine ─────────────────────────────────────────────
// Situation-aware positive messages when budget thresholds are crossed.
// NEVER guilt-trips — always reframes positively.

const CATEGORY_TIPS = {
  Food: [
    "Pack lunch 2 days this week — small change, big savings! 🍱",
    "Cook at home-la try pannu — healthier + cheaper! 🍳",
    "Meal prep Sunday-la pannu — whole week set! 💪",
  ],
  Transport: [
    "Carpool or public transport oru naal try pannu 🚌",
    "Short distances-la walk pannu — health + savings! 🚶",
    "Fuel expenses check pannu — route optimize pannalaam 🗺️",
  ],
  Shopping: [
    "24-hour rule try pannu — buy panra munnadi oru naal wait pannu 🧘",
    "Wishlist-la add pannu, next month paaru — still want-a? 📝",
    "Sale wait pannu — patience pays off! 🏷️",
  ],
  Entertainment: [
    "Free events, parks, home movie night — fun doesn't need money! 🎬",
    "One premium experience > many average ones — quality pick pannu ✨",
    "Friends-oda potluck plan pannu — fun + budget friendly! 🎉",
  ],
  Bills: [
    "Annual plans check pannu — monthly-a vida cheap aagum 📋",
    "Unused subscriptions cancel pannu — audit this month! 🔍",
    "Auto-pay set pannu — late fees avoid aagum ✅",
  ],
  Groceries: [
    "List potu poonga — impulse buys reduce aagum! 📝",
    "Weekly once bulk buy — daily-a vida cheaper 🛒",
    "Local market try pannu — supermarket-a vida fresh + cheap! 🥬",
  ],
  Health: [
    "Health spend = life investment — no guilt here! 💊",
    "Prevention > cure — regular checkup saves money long term 🩺",
    "Generic medicines ask pannu — same quality, less cost 💡",
  ],
};

const GENERAL_TIPS = [
  "Oru simple thing try pannu — 3 days no-spend challenge! 🧘",
  "Remaining days-la daily limit set pannu — small goals = big wins! 🎯",
  "Next month fresh start — but intha month-oda awareness nee earn panniteenga! 💪",
];

/**
 * Get a compassionate, situation-aware message when budget is exceeded or approaching.
 *
 * @param {object} opts
 * @param {string} opts.category - which budget category
 * @param {number} opts.spent - amount spent so far
 * @param {number} opts.budget - budget limit
 * @param {number} opts.daysLeft - days remaining in month
 * @param {number} opts.totalIncome - month's total income (for context)
 * @param {number} opts.totalSpent - month's total spent (across all categories)
 * @param {number} opts.totalBudget - sum of all budgets
 * @param {number} [opts.consecutiveMonthsOver] - how many months this category has been over
 * @returns {{ message: string, tip: string, severity: "gentle"|"moderate"|"compassion"|"kind", emoji: string }}
 */
export function getBudgetCompassion(opts) {
  const {
    category, spent, budget, daysLeft, totalIncome = 0,
    totalSpent = 0, totalBudget = 0, consecutiveMonthsOver = 0,
  } = opts;

  const percent = budget > 0 ? Math.round((spent / budget) * 100) : 0;
  const remaining = budget - spent;
  const overBy = Math.max(0, spent - budget);

  // Day-seeded random for variety
  const dayOfYear = Math.floor((Date.now() - new Date(new Date().getFullYear(), 0, 0).getTime()) / 86400000);

  // Get category-specific tip
  const catTips = CATEGORY_TIPS[category] || GENERAL_TIPS;
  const tip = catTips[dayOfYear % catTips.length];
  const generalTip = GENERAL_TIPS[dayOfYear % GENERAL_TIPS.length];

  // ── Approaching budget (75-99%) ─────────────────────────────
  if (percent >= 75 && percent < 100) {
    const dailyRemaining = daysLeft > 0 ? remaining / daysLeft : 0;

    if (daysLeft <= 3) {
      return {
        message: `${category} almost done — just ${daysLeft} day${daysLeft !== 1 ? "s" : ""} left! Nee manage pannuva! ⚡`,
        tip,
        severity: "gentle",
        emoji: "⚡",
      };
    }

    return {
      message: `${category}: ${percent}% used — still ${formatINR(remaining)} left for ${daysLeft} days (${formatINR(Math.round(dailyRemaining))}/day). You're aware, that's what matters! 🧠`,
      tip,
      severity: "gentle",
      emoji: "💡",
    };
  }

  // ── Just crossed (100-115%) ─────────────────────────────────
  if (percent >= 100 && percent < 115) {
    // Check if overall savings are still positive
    if (totalIncome > 0 && totalSpent < totalIncome) {
      return {
        message: `${category} budget crossed — but overall nee still savings-la irukka! That's the real scorecard! 🏆`,
        tip,
        severity: "gentle",
        emoji: "💚",
      };
    }

    return {
      message: `${category} budget touch panniduchu — paravala! Nee track pannra, most people that-uve pannala. 💪`,
      tip,
      severity: "gentle",
      emoji: "💪",
    };
  }

  // ── Moderately over (115-150%) ──────────────────────────────
  if (percent >= 115 && percent < 150) {
    if (consecutiveMonthsOver >= 2) {
      return {
        message: `${category} ${consecutiveMonthsOver} months-a over pogudhu — maybe budget-a konjam increase pannalama? Realistic budget = less stress! 🎯`,
        tip: `Current budget ${formatINR(budget)} → Maybe ${formatINR(Math.round(spent * 0.95 / 100) * 100)} more comfortable-a irukum`,
        severity: "moderate",
        emoji: "🎯",
      };
    }

    return {
      message: `${category} ${percent}% — konjam over, but awareness irukku! ${daysLeft > 5 ? `Remaining ${daysLeft} days-la adjust pannalaam` : "Month almost over — fresh start varudhu!"} 🌱`,
      tip,
      severity: "moderate",
      emoji: "🌱",
    };
  }

  // ── Significantly over (150%+) ──────────────────────────────
  if (percent >= 150) {
    if (daysLeft <= 5) {
      return {
        message: `Tough month for ${category} — but tomorrow is a BRAND NEW month! Clean slate, fresh energy! 🌅`,
        tip: generalTip,
        severity: "compassion",
        emoji: "🌅",
      };
    }

    return {
      message: `${category} spending high-a pogudhu — but nee STILL tracking! Most people over-spend AND don't track. Nee aware irukka — that's real strength! 🌟`,
      tip: generalTip,
      severity: "kind",
      emoji: "🌟",
    };
  }

  // ── Under budget (default) ──────────────────────────────────
  if (percent <= 50) {
    return {
      message: `${category}: ${percent}% — romba nalla control! Incredible discipline! 🏆`,
      tip: "",
      severity: "gentle",
      emoji: "🏆",
    };
  }

  return {
    message: `${category}: ${percent}% used — on track! Nalla pogudhu! ✅`,
    tip: "",
    severity: "gentle",
    emoji: "✅",
  };
}

/**
 * Get an overall budget health message (across all categories).
 *
 * @param {Array<{ category: string, spent: number, budget: number }>} budgetStatus
 * @param {number} daysLeft
 * @param {number} totalIncome
 * @returns {{ message: string, emoji: string, severity: string }}
 */
export function getOverallBudgetHealth(budgetStatus, daysLeft, totalIncome) {
  if (!budgetStatus.length) {
    return { message: "", emoji: "", severity: "none" };
  }

  const totalBudget = budgetStatus.reduce((s, b) => s + b.budget, 0);
  const totalSpent = budgetStatus.reduce((s, b) => s + b.spent, 0);
  const overCount = budgetStatus.filter((b) => b.spent > b.budget).length;
  const overallPercent = totalBudget > 0 ? Math.round((totalSpent / totalBudget) * 100) : 0;

  if (overCount === 0 && overallPercent < 70) {
    return {
      message: `All budgets under control! ${overallPercent}% used — vera level discipline! 🌟`,
      emoji: "🌟",
      severity: "positive",
    };
  }

  if (overCount === 0 && overallPercent < 90) {
    return {
      message: `Budget on track — ${overallPercent}% used with ${daysLeft} days left. Steady pace! ✅`,
      emoji: "✅",
      severity: "positive",
    };
  }

  if (overCount === 1) {
    const over = budgetStatus.find((b) => b.spent > b.budget);
    return {
      message: `Only ${over.category} crossed — rest all under control! One category manageable! 💪`,
      emoji: "💪",
      severity: "gentle",
    };
  }

  if (overCount >= 2 && overCount < budgetStatus.length) {
    return {
      message: `${overCount} budgets crossed — but ${budgetStatus.length - overCount} still going strong! Focus on what's working! 🎯`,
      emoji: "🎯",
      severity: "moderate",
    };
  }

  // All budgets crossed
  if (totalIncome > 0 && totalSpent < totalIncome) {
    return {
      message: `Budgets crossed — but un savings still positive! Budget limits adjust pannalaam, savings irundha podhum! 💚`,
      emoji: "💚",
      severity: "compassion",
    };
  }

  return {
    message: `Tough month — but nee track pannitu irukka, that takes real courage. Fresh month varudhu! 🌅`,
    emoji: "🌅",
    severity: "kind",
  };
}

// ── Helpers ──────────────────────────────────────────────────────────────

function formatINR(amount) {
  return new Intl.NumberFormat("en-IN", {
    style: "currency",
    currency: "INR",
    maximumFractionDigits: 0,
  }).format(amount);
}
