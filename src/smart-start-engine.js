// ── Smart Start Engine ────────────────────────────────────────────────────
// New Year forecast & goal-setting experience.
// Shows in January 1-15, powered by previous year's data.
//
// Features:
//   1. Last year quick recap (3-second summary)
//   2. Auto-generated category budgets with improvement targets
//   3. Monthly spending prediction based on seasonal patterns
//   4. Savings goal setter with slider
//   5. Fun financial fortune / prediction (Tanglish)

import { normalizeType } from "./balance-engine.js";
import { generateSmartBudgets } from "./smart-budget-engine.js";

// ── Helpers ──────────────────────────────────────────────────────────────

function getMonthKey(dk) {
  return String(dk).slice(0, 7);
}

const MONTH_NAMES = [
  "January", "February", "March", "April", "May", "June",
  "July", "August", "September", "October", "November", "December",
];

// ── Main Engine ──────────────────────────────────────────────────────────

/**
 * Generate Smart Start data for the new year.
 *
 * @param {Array} expenses - all expenses
 * @param {Array} accounts - all accounts
 * @param {Array} existingBudgets - current budgets
 * @param {number} [newYear] - the new year (default: current year)
 * @returns {object} data for the Smart Start UI
 */
export function generateSmartStart(expenses, accounts, existingBudgets, newYear) {
  const targetYear = newYear || new Date().getFullYear();
  const lastYear = targetYear - 1;
  const lastYearPrefix = `${lastYear}-`;

  const active = expenses.filter((e) => !e.deleted);
  const lastYearExpenses = active.filter((e) => String(e.dateKey).startsWith(lastYearPrefix));

  if (lastYearExpenses.length < 5) {
    return { hasData: false, year: targetYear, lastYear };
  }

  const debits = lastYearExpenses.filter((e) => normalizeType(e.type) === "debit");
  const credits = lastYearExpenses.filter((e) => normalizeType(e.type) === "credit");

  // ── 1. Last Year Quick Recap ───────────────────────────────────────
  const totalSpent = debits.reduce((s, e) => s + Number(e.amount || 0), 0);
  const totalIncome = credits.reduce((s, e) => s + Number(e.amount || 0), 0);
  const totalSavings = totalIncome - totalSpent;
  const savingsRate = totalIncome > 0 ? Math.round((totalSavings / totalIncome) * 100) : 0;
  const totalTransactions = lastYearExpenses.length;

  // ── 2. Smart Budget Suggestions ────────────────────────────────────
  const budgetSuggestions = generateSmartBudgets(expenses, existingBudgets, {
    improvementRate: 0.05,
    bufferRate: 0.05,
    monthsBack: 3,
  });

  // ── 3. Monthly Prediction ──────────────────────────────────────────
  // Use last year's monthly pattern to predict this year
  const monthlyPredictions = [];
  const lastYearMonthly = [];

  for (let m = 1; m <= 12; m++) {
    const mk = `${lastYear}-${String(m).padStart(2, "0")}`;
    const monthDebits = debits.filter((e) => getMonthKey(e.dateKey) === mk);
    const spent = monthDebits.reduce((s, e) => s + Number(e.amount || 0), 0);
    lastYearMonthly.push(spent);
  }

  // Predict with 5% improvement target applied
  const avgMonthlySpend = lastYearMonthly.filter((v) => v > 0).reduce((s, v) => s + v, 0) /
    Math.max(1, lastYearMonthly.filter((v) => v > 0).length);

  for (let m = 0; m < 12; m++) {
    const lastYearAmount = lastYearMonthly[m];
    // If we have last year's data for this month, use it with improvement
    // Otherwise use the average
    const predicted = lastYearAmount > 0
      ? Math.round(lastYearAmount * 0.95) // 5% improvement
      : Math.round(avgMonthlySpend * 0.95);

    monthlyPredictions.push({
      month: m + 1,
      monthName: MONTH_NAMES[m],
      predicted,
      lastYear: lastYearAmount,
    });
  }

  const predictedAnnualSpend = monthlyPredictions.reduce((s, m) => s + m.predicted, 0);

  // ── 4. Savings Goal ────────────────────────────────────────────────
  const suggestedSavingsGoal = totalIncome > 0
    ? Math.round(totalIncome * Math.min(0.3, (savingsRate + 10) / 100)) // Current rate + 10% boost, max 30%
    : 0;

  const suggestedSavingsRate = totalIncome > 0
    ? Math.min(30, Math.max(5, savingsRate + 5))
    : 10;

  // ── 5. Financial Fortune ───────────────────────────────────────────
  const fortune = generateFinancialFortune(savingsRate, totalTransactions, totalSpent, targetYear);

  // ── 6. Key Improvement Areas ───────────────────────────────────────
  const improvements = budgetSuggestions.suggestions
    .filter((s) => s.savingsPotential > 0)
    .slice(0, 3)
    .map((s) => ({
      category: s.category,
      currentAvg: s.weightedAvg,
      suggested: s.suggestedAmount,
      saving: s.savingsPotential,
    }));

  const totalPotentialSaving = improvements.reduce((s, i) => s + i.saving, 0) * 12;

  return {
    hasData: true,
    year: targetYear,
    lastYear,

    // Last year recap
    lastYearSpent: totalSpent,
    lastYearIncome: totalIncome,
    lastYearSavings: totalSavings,
    lastYearSavingsRate: savingsRate,
    lastYearTransactions: totalTransactions,

    // Budget suggestions
    budgetSuggestions,

    // Predictions
    monthlyPredictions,
    predictedAnnualSpend,
    avgMonthlySpend: Math.round(avgMonthlySpend),

    // Goals
    suggestedSavingsGoal,
    suggestedSavingsRate,

    // Fortune
    fortune,

    // Improvements
    improvements,
    totalPotentialSaving,
  };
}

// ── Financial Fortune Generator ──────────────────────────────────────────

function generateFinancialFortune(savingsRate, totalTransactions, totalSpent, year) {
  const y = year || new Date().getFullYear();
  // Pick a fortune category based on spending patterns
  const fortunes = [];

  if (savingsRate >= 25) {
    fortunes.push(
      {
        title: "🌟 Pana Yogam!",
        prediction: `${y}-la un savings power DOUBLE aagum! Investments-la nalla returns varum. Keep doing what you're doing!`,
        luckyMonth: "March",
        luckyCategory: "Investment",
      },
      {
        title: "💎 Diamond Hands!",
        prediction: `Un discipline romba strong — intha year oru major financial milestone achieve pannuva! Emergency fund full aagum!`,
        luckyMonth: "July",
        luckyCategory: "Savings",
      },
    );
  } else if (savingsRate >= 10) {
    fortunes.push(
      {
        title: "🚀 Rocket Year!",
        prediction: `${y} un breakthrough year — small changes, massive results! Un savings rate 2x aaga chance irukku!`,
        luckyMonth: "May",
        luckyCategory: "Education",
      },
      {
        title: "⚡ Power Up!",
        prediction: `Intha year un financial awareness vera level aagum! Budget discipline varum, automatic-a savings increase aagum!`,
        luckyMonth: "April",
        luckyCategory: "Health",
      },
    );
  } else if (savingsRate >= 0) {
    fortunes.push(
      {
        title: "🌱 Growth Year!",
        prediction: `${y}-la un money management evolve aagum! Small wins accumulate aagi year end-la surprise savings irukum!`,
        luckyMonth: "June",
        luckyCategory: "Groceries",
      },
      {
        title: "🔄 Turnaround Time!",
        prediction: `Intha year oru financial shift varum — un awareness already strong, results follow aagum! Believe it!`,
        luckyMonth: "September",
        luckyCategory: "Food",
      },
    );
  } else {
    fortunes.push(
      {
        title: "🌅 Fresh Start!",
        prediction: `${y} un year da! Last year tough aanalum, intha year completely different aagum. Tracking alone-la 20% improvement varum!`,
        luckyMonth: "February",
        luckyCategory: "Transport",
      },
      {
        title: "💪 Comeback Year!",
        prediction: `Every champion has a comeback story — ${y} is yours! Small steps, big transformation. Un time varudhu!`,
        luckyMonth: "October",
        luckyCategory: "Bills",
      },
    );
  }

  // If many transactions, they're detail-oriented
  if (totalTransactions > 200) {
    fortunes.push({
      title: "📊 Data Master!",
      prediction: `Un tracking dedication vera level! ${y}-la un data un best financial advisor aagum — patterns theriyum, decisions improve aagum!`,
      luckyMonth: "January",
      luckyCategory: "Investment",
    });
  }

  // Day-seeded selection for consistency
  const dayOfYear = Math.floor((Date.now() - new Date(new Date().getFullYear(), 0, 0).getTime()) / 86400000);
  return fortunes[dayOfYear % fortunes.length];
}

// ── Slide Configuration ──────────────────────────────────────────────────

export const SMART_START_SLIDES = [
  "welcome",      // New year welcome
  "recap",        // Last year 3-second recap
  "budgets",      // Smart budget suggestions
  "prediction",   // Monthly spending forecast
  "goal",         // Savings goal setter
  "fortune",      // Financial fortune card
];

/**
 * Check if Smart Start should be shown.
 * Shows January 1-15 of any year.
 */
export function shouldShowSmartStart() {
  const now = new Date();
  return now.getMonth() === 0 && now.getDate() <= 15;
}
