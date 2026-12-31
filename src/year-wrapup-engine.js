// ── Year Wrap-up Engine ───────────────────────────────────────────────────
// "Spotify Wrapped" for your expenses — a beautiful year-end summary
// with fun stats, personality insights, and celebration.
//
// Computes all annual data needed for the multi-slide wrap-up story:
//   1. Total overview (income, expense, savings, transactions)
//   2. Month-by-month journey with best/worst months
//   3. Category breakdown with top spenders
//   4. Spending patterns (weekday vs weekend, time-based)
//   5. Streaks & achievements
//   6. Fun personality type based on spending habits
//   7. Tanglish motivational closing

import { normalizeType } from "./balance-engine.js";

// ── Helpers ──────────────────────────────────────────────────────────────

function dateKeyToDate(dk) {
  const [y, m, d] = dk.split("-").map(Number);
  return new Date(y, m - 1, d);
}

function getMonthKey(dk) {
  return String(dk).slice(0, 7);
}

function getDayOfWeek(dk) {
  const [y, m, d] = dk.split("-").map(Number);
  return new Date(y, m - 1, d).getDay();
}

const MONTH_NAMES = [
  "January", "February", "March", "April", "May", "June",
  "July", "August", "September", "October", "November", "December",
];

const MONTH_NAMES_SHORT = [
  "Jan", "Feb", "Mar", "Apr", "May", "Jun",
  "Jul", "Aug", "Sep", "Oct", "Nov", "Dec",
];

const CATEGORY_EMOJIS = {
  Food: "🍽️", Transport: "🚗", Shopping: "🛍️", Bills: "📱", Health: "💊",
  Entertainment: "🎬", Education: "📚", Groceries: "🛒", Fuel: "⛽",
  Recharge: "📲", EMI: "🏦", Rent: "🏠", Gift: "🎁", Investment: "📈",
  Utilities: "💡", Other: "📋",
};

// ── Main Engine ──────────────────────────────────────────────────────────

/**
 * Generate the complete year wrap-up data.
 *
 * @param {Array} expenses - all expenses from DB
 * @param {Array} accounts - all accounts
 * @param {number} year - the year to summarize (defaults to current)
 * @returns {object} comprehensive year stats for the wrap-up UI
 */
export function generateYearWrapup(expenses, accounts, year) {
  const targetYear = year || new Date().getFullYear();
  const yearPrefix = `${targetYear}-`;

  // Filter to target year, non-deleted
  const active = expenses.filter(
    (e) => !e.deleted && String(e.dateKey).startsWith(yearPrefix)
  );

  if (active.length < 3) {
    return { hasData: false, year: targetYear };
  }

  // Split by type
  const debits = active.filter((e) => normalizeType(e.type) === "debit");
  const credits = active.filter((e) => normalizeType(e.type) === "credit");
  const transfers = active.filter((e) => normalizeType(e.type) === "transfer");

  // ── 1. Overview Stats ──────────────────────────────────────────────
  const totalSpent = debits.reduce((s, e) => s + Number(e.amount || 0), 0);
  const totalIncome = credits.reduce((s, e) => s + Number(e.amount || 0), 0);
  const totalSavings = totalIncome - totalSpent;
  const savingsRate = totalIncome > 0 ? Math.round((totalSavings / totalIncome) * 100) : 0;
  const totalTransactions = active.length;
  const totalDebits = debits.length;
  const totalCredits = credits.length;

  // ── 2. Month-by-Month Journey ──────────────────────────────────────
  const monthlyData = [];
  for (let m = 1; m <= 12; m++) {
    const mk = `${targetYear}-${String(m).padStart(2, "0")}`;
    const monthDebits = debits.filter((e) => getMonthKey(e.dateKey) === mk);
    const monthCredits = credits.filter((e) => getMonthKey(e.dateKey) === mk);
    const spent = monthDebits.reduce((s, e) => s + Number(e.amount || 0), 0);
    const income = monthCredits.reduce((s, e) => s + Number(e.amount || 0), 0);
    const txCount = active.filter((e) => getMonthKey(e.dateKey) === mk).length;

    monthlyData.push({
      month: m,
      monthName: MONTH_NAMES[m - 1],
      monthShort: MONTH_NAMES_SHORT[m - 1],
      spent,
      income,
      savings: income - spent,
      txCount,
      hasData: txCount > 0,
    });
  }

  const activeMonths = monthlyData.filter((m) => m.hasData);
  const maxSpentMonth = activeMonths.reduce(
    (max, m) => (m.spent > max.spent ? m : max),
    activeMonths[0] || { monthName: "-", spent: 0 }
  );
  const minSpentMonth = activeMonths
    .filter((m) => m.spent > 0)
    .reduce(
      (min, m) => (m.spent < min.spent ? m : min),
      activeMonths[0] || { monthName: "-", spent: 0 }
    );
  const bestSavingsMonth = activeMonths.reduce(
    (best, m) => (m.savings > best.savings ? m : best),
    activeMonths[0] || { monthName: "-", savings: 0 }
  );

  // ── 3. Category Breakdown ──────────────────────────────────────────
  const categoryMap = new Map();
  for (const e of debits) {
    const cat = e.category || "Other";
    categoryMap.set(cat, (categoryMap.get(cat) || 0) + Number(e.amount || 0));
  }

  const categories = [...categoryMap.entries()]
    .map(([name, amount]) => ({
      name,
      amount,
      emoji: CATEGORY_EMOJIS[name] || "📋",
      percentage: totalSpent > 0 ? Math.round((amount / totalSpent) * 100) : 0,
    }))
    .sort((a, b) => b.amount - a.amount);

  const topCategories = categories.slice(0, 5);
  const totalCategories = categories.length;

  // ── 4. Spending Patterns ───────────────────────────────────────────

  // Weekday vs Weekend
  let weekdaySpend = 0, weekendSpend = 0, weekdayCount = 0, weekendCount = 0;
  const dayTotals = new Map();
  for (const e of debits) {
    dayTotals.set(e.dateKey, (dayTotals.get(e.dateKey) || 0) + Number(e.amount || 0));
  }
  for (const [dk, total] of dayTotals) {
    const dow = getDayOfWeek(dk);
    if (dow === 0 || dow === 6) { weekendSpend += total; weekendCount++; }
    else { weekdaySpend += total; weekdayCount++; }
  }
  const avgWeekday = weekdayCount > 0 ? weekdaySpend / weekdayCount : 0;
  const avgWeekend = weekendCount > 0 ? weekendSpend / weekendCount : 0;

  // Day of week spending
  const dayOfWeekSpend = [0, 0, 0, 0, 0, 0, 0];
  const dayOfWeekCounts = [0, 0, 0, 0, 0, 0, 0];
  for (const e of debits) {
    const dow = getDayOfWeek(e.dateKey);
    dayOfWeekSpend[dow] += Number(e.amount || 0);
    dayOfWeekCounts[dow]++;
  }
  const dayNames = ["Sunday", "Monday", "Tuesday", "Wednesday", "Thursday", "Friday", "Saturday"];
  const dayAverages = dayOfWeekSpend.map((s, i) => dayOfWeekCounts[i] > 0 ? s / dayOfWeekCounts[i] : 0);
  const topSpendDay = dayAverages.indexOf(Math.max(...dayAverages));
  const lowSpendDay = dayAverages.indexOf(Math.min(...dayAverages.filter((v) => v > 0)));

  // ── 5. Record Breakers ─────────────────────────────────────────────

  // Biggest single expense
  const biggestExpense = debits.reduce(
    (max, e) => (Number(e.amount || 0) > Number(max.amount || 0) ? e : max),
    debits[0] || { amount: 0, description: "-", category: "-", dateKey: "-" }
  );

  // Biggest spending day (total)
  let biggestDayKey = "";
  let biggestDayTotal = 0;
  for (const [dk, total] of dayTotals) {
    if (total > biggestDayTotal) {
      biggestDayTotal = total;
      biggestDayKey = dk;
    }
  }

  // Most transactions in a single day
  const txPerDay = new Map();
  for (const e of active) {
    txPerDay.set(e.dateKey, (txPerDay.get(e.dateKey) || 0) + 1);
  }
  let busiestDay = "";
  let busiestDayCount = 0;
  for (const [dk, count] of txPerDay) {
    if (count > busiestDayCount) {
      busiestDayCount = count;
      busiestDay = dk;
    }
  }

  // Smallest expense
  const smallestExpense = debits.reduce(
    (min, e) => (Number(e.amount || 0) < Number(min.amount || 0) && Number(e.amount) > 0 ? e : min),
    debits[0] || { amount: 0 }
  );

  // ── 6. Tracking Discipline ─────────────────────────────────────────

  // Unique days with entries
  const trackedDays = new Set(active.map((e) => e.dateKey));
  const totalTrackedDays = trackedDays.size;

  // No-spend days (days tracked but zero debits)
  const debitDays = new Set(debits.map((e) => e.dateKey));
  const noSpendDays = [...trackedDays].filter((dk) => !debitDays.has(dk)).length;

  // Calculate longest tracking streak
  const sortedDays = [...trackedDays].sort();
  let longestStreak = 0;
  let currentStreak = 1;
  for (let i = 1; i < sortedDays.length; i++) {
    const prev = dateKeyToDate(sortedDays[i - 1]);
    const curr = dateKeyToDate(sortedDays[i]);
    const diffDays = Math.round((curr - prev) / (1000 * 60 * 60 * 24));
    if (diffDays === 1) {
      currentStreak++;
    } else {
      longestStreak = Math.max(longestStreak, currentStreak);
      currentStreak = 1;
    }
  }
  longestStreak = Math.max(longestStreak, currentStreak);

  // Calculate longest no-spend streak
  const sortedDebitDays = [...dayTotals.keys()].sort();
  let longestNoSpendStreak = 0;
  if (sortedDays.length > 1) {
    let noSpendRun = 0;
    for (let i = 1; i < sortedDays.length; i++) {
      const dk = sortedDays[i];
      if (!debitDays.has(dk)) {
        noSpendRun++;
        longestNoSpendStreak = Math.max(longestNoSpendStreak, noSpendRun);
      } else {
        noSpendRun = 0;
      }
    }
  }

  // Average daily spend
  const avgDailySpend = totalTrackedDays > 0 ? totalSpent / totalTrackedDays : 0;

  // Average per transaction
  const avgPerTransaction = totalDebits > 0 ? totalSpent / totalDebits : 0;

  // ── 7. Fun Personality Type ────────────────────────────────────────
  const personality = determinePersonality({
    savingsRate,
    totalCategories,
    longestStreak,
    topCategories,
    totalTransactions,
    noSpendDays,
    avgWeekend,
    avgWeekday,
    totalTrackedDays,
  });

  // ── 8. First & Last Transaction ────────────────────────────────────
  const sortedAll = [...active].sort((a, b) => a.dateKey.localeCompare(b.dateKey));
  const firstTransaction = sortedAll[0];
  const lastTransaction = sortedAll[sortedAll.length - 1];

  // ── 9. Fun Facts ───────────────────────────────────────────────────
  const funFacts = generateFunFacts({
    totalSpent,
    totalTransactions,
    avgDailySpend,
    biggestExpense,
    smallestExpense,
    noSpendDays,
    longestStreak,
    topCategories,
    totalTrackedDays,
    weekendSpend,
    weekdaySpend,
  });

  return {
    hasData: true,
    year: targetYear,

    // Overview
    totalSpent,
    totalIncome,
    totalSavings,
    savingsRate,
    totalTransactions,
    totalDebits,
    totalCredits,

    // Monthly journey
    monthlyData,
    activeMonths: activeMonths.length,
    maxSpentMonth,
    minSpentMonth,
    bestSavingsMonth,

    // Categories
    categories,
    topCategories,
    totalCategories,

    // Patterns
    avgWeekday,
    avgWeekend,
    weekdaySpend,
    weekendSpend,
    topSpendDay: dayNames[topSpendDay],
    lowSpendDay: dayNames[lowSpendDay],
    dayAverages,

    // Record breakers
    biggestExpense,
    biggestDayKey,
    biggestDayTotal,
    busiestDay,
    busiestDayCount,
    smallestExpense,

    // Discipline
    totalTrackedDays,
    noSpendDays,
    longestStreak,
    longestNoSpendStreak,
    avgDailySpend,
    avgPerTransaction,

    // Personality
    personality,

    // Timeline
    firstTransaction,
    lastTransaction,

    // Fun facts
    funFacts,
  };
}

// ── Personality Type Generator ───────────────────────────────────────────

function determinePersonality(stats) {
  const {
    savingsRate, totalCategories, longestStreak, topCategories,
    totalTransactions, noSpendDays, avgWeekend, avgWeekday, totalTrackedDays,
  } = stats;

  // Score different traits
  const traits = {
    saver: 0,
    spender: 0,
    disciplined: 0,
    explorer: 0,
    weekendWarrior: 0,
    minimalist: 0,
  };

  if (savingsRate >= 40) traits.saver += 3;
  else if (savingsRate >= 20) traits.saver += 2;
  else if (savingsRate >= 5) traits.saver += 1;

  if (savingsRate < 0) traits.spender += 2;
  if (savingsRate < -20) traits.spender += 2;

  if (longestStreak >= 30) traits.disciplined += 3;
  else if (longestStreak >= 14) traits.disciplined += 2;
  else if (longestStreak >= 7) traits.disciplined += 1;

  if (totalTrackedDays > 200) traits.disciplined += 2;

  if (totalCategories >= 8) traits.explorer += 2;
  if (totalCategories >= 12) traits.explorer += 1;

  if (noSpendDays >= 30) traits.minimalist += 2;
  if (noSpendDays >= 60) traits.minimalist += 1;

  if (avgWeekend > avgWeekday * 1.5) traits.weekendWarrior += 2;
  if (avgWeekend > avgWeekday * 2) traits.weekendWarrior += 1;

  // Find dominant trait
  const sorted = Object.entries(traits).sort((a, b) => b[1] - a[1]);
  const dominant = sorted[0][0];
  const secondary = sorted[1][0];

  const personalities = {
    saver: {
      title: "The Super Saver 🏦",
      titleTA: "சூப்பர் சேமிப்பாளர்",
      emoji: "🏦",
      color: "#10B981",
      description: "Nee oru savings machine da! Panam save panradhu un blood-la irukku. Future-la nee romba comfortable-a iruppa!",
      tip: "Un savings discipline vera level — keep investing for compounding magic! 📈",
    },
    spender: {
      title: "The Bold Spender 💎",
      titleTA: "தைரியமான செலவாளி",
      emoji: "💎",
      color: "#F59E0B",
      description: "Life-a full-a enjoy pannura! Spending-la guilt illa, but intha year un awareness romba improve aairuchu!",
      tip: "Next year oru simple budget try pannu — un spending quality-ye improve aagum! 🎯",
    },
    disciplined: {
      title: "The Discipline King 👑",
      titleTA: "ஒழுங்கு மன்னன்",
      emoji: "👑",
      color: "#6366F1",
      description: "Tracking consistency vera level! Nee miss pannama record pannura — adhu thaan real financial awareness!",
      tip: "Un discipline is your superpower — automate investments to maximize it! ⚡",
    },
    explorer: {
      title: "The Life Explorer 🌍",
      titleTA: "வாழ்க்கை ஆய்வாளர்",
      emoji: "🌍",
      color: "#EC4899",
      description: "Nee oru versatile spender! Different categories-la diverse-a spend pannura — life full-a enjoy pannra!",
      tip: "Un diverse spending shows a rich life — just make sure the top categories align with your values! 💚",
    },
    weekendWarrior: {
      title: "The Weekend Warrior ⚔️",
      titleTA: "வீக்கெண்ட் போர்வீரன்",
      emoji: "⚔️",
      color: "#F97316",
      description: "Weekdays-la control, weekends-la enjoy! Work-life balance un spending-layum theriyudhu!",
      tip: "Weekend fun is important — try a 'weekend budget' to enjoy guilt-free! 🎉",
    },
    minimalist: {
      title: "The Zen Master 🧘",
      titleTA: "ஜென் மாஸ்டர்",
      emoji: "🧘",
      color: "#14B8A6",
      description: "No-spend days romba irukku! Nee unnecessary spending avoid pannra — true minimalist mindset!",
      tip: "Un minimalist approach is powerful — the money you don't spend is the easiest money saved! ✨",
    },
  };

  const result = personalities[dominant];
  result.dominant = dominant;
  result.secondary = secondary;
  result.traits = traits;
  return result;
}

// ── Fun Facts Generator ──────────────────────────────────────────────────

function generateFunFacts(stats) {
  const {
    totalSpent, totalTransactions, avgDailySpend, biggestExpense,
    smallestExpense, noSpendDays, longestStreak, topCategories,
    totalTrackedDays, weekendSpend, weekdaySpend,
  } = stats;

  const facts = [];

  // Coffee equivalent
  const coffeePrice = 150; // avg coffee price
  const coffees = Math.floor(totalSpent / coffeePrice);
  if (coffees > 10) {
    facts.push({
      emoji: "☕",
      text: `Un total spending = ${coffees.toLocaleString()} cups of filter coffee!`,
    });
  }

  // Per-transaction average
  if (totalTransactions > 0) {
    const avg = Math.round(totalSpent / totalTransactions);
    facts.push({
      emoji: "📊",
      text: `Average per transaction: ₹${avg.toLocaleString()}`,
    });
  }

  // Daily average
  if (avgDailySpend > 0) {
    facts.push({
      emoji: "📅",
      text: `Nee daily average ₹${Math.round(avgDailySpend).toLocaleString()} spend panniteenga!`,
    });
  }

  // No-spend achievement
  if (noSpendDays > 0) {
    const saved = Math.round(noSpendDays * avgDailySpend);
    facts.push({
      emoji: "🧘",
      text: `${noSpendDays} no-spend days! Approximately ₹${saved.toLocaleString()} saved!`,
    });
  }

  // Tracking dedication
  if (totalTrackedDays > 100) {
    facts.push({
      emoji: "📱",
      text: `Nee ${totalTrackedDays} days track panniteenga — out of 365!`,
    });
  }

  // Biggest vs smallest
  if (biggestExpense && smallestExpense && Number(biggestExpense.amount) > 0 && Number(smallestExpense.amount) > 0) {
    const ratio = Math.round(Number(biggestExpense.amount) / Number(smallestExpense.amount));
    if (ratio > 10) {
      facts.push({
        emoji: "📏",
        text: `Biggest expense is ${ratio}x your smallest!`,
      });
    }
  }

  // Streak pride
  if (longestStreak >= 7) {
    facts.push({
      emoji: "🔥",
      text: `Longest tracking streak: ${longestStreak} days! That's serious commitment!`,
    });
  }

  // Weekend fact
  if (weekendSpend > 0 && weekdaySpend > 0) {
    const pct = Math.round((weekendSpend / (weekendSpend + weekdaySpend)) * 100);
    facts.push({
      emoji: "🎉",
      text: `Weekend spending = ${pct}% of your total. ${pct > 40 ? "Weekend enjoyer!" : "Weekday steady spender!"}`,
    });
  }

  // Top category dominance
  if (topCategories.length > 0 && topCategories[0].percentage >= 30) {
    facts.push({
      emoji: topCategories[0].emoji,
      text: `${topCategories[0].name} dominates at ${topCategories[0].percentage}% of all spending!`,
    });
  }

  return facts.slice(0, 6); // Max 6 fun facts
}

// ── Slide Configuration ──────────────────────────────────────────────────
// Defines the wrap-up story flow (used by the UI renderer)

export const WRAPUP_SLIDES = [
  "intro",        // Year intro with animation
  "overview",     // Total income, expense, savings
  "monthly",      // Month-by-month journey
  "categories",   // Top spending categories
  "records",      // Record breakers (biggest expense, busiest day)
  "patterns",     // Weekend vs weekday, top spending day
  "discipline",   // Tracking streak, no-spend days
  "personality",  // Fun personality type
  "funfacts",     // Fun facts
  "closing",      // Motivational closing + share
];

// ── Closing Messages ─────────────────────────────────────────────────────

export function getClosingMessage(savingsRate, totalTrackedDays) {
  if (totalTrackedDays < 30) {
    return {
      text: "Nee start panniteenga — adhu thaan important! Next year full-a track pannu, un financial life transform aagum! 🌱",
      emoji: "🌱",
    };
  }
  if (savingsRate >= 30) {
    return {
      text: "Nee oru financial rockstar da! Intha discipline-oda continue pannu — un future romba bright! 🌟",
      emoji: "🏆",
    };
  }
  if (savingsRate >= 10) {
    return {
      text: "Solid year! Nee nalla manage panniteenga. Next year innum better aagum — believe it! 💪",
      emoji: "🔥",
    };
  }
  if (savingsRate >= 0) {
    return {
      text: "Nee break-even panniteenga — that takes effort! Next year savings-a konjam increase pannu, nee fly pannuva! ✈️",
      emoji: "✨",
    };
  }
  return {
    text: "Tough year financially, but nee track panniteenga — awareness irukku means improvement varum! Next year un year da! 💫",
    emoji: "💫",
  };
}
