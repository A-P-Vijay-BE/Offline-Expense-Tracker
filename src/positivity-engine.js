// ── Positivity Engine ─────────────────────────────────────────────────────
// Makes the expense tracker feel warm, encouraging, and stress-free.
// Every scenario — over budget, no-spend, first entry, milestone — gets
// a positive spin. No guilt, only growth mindset.
//
// Features:
//   1. Tanglish greetings (time-aware, day-aware, contextual)
//   2. Smart post-entry encouragement messages (every scenario)
//   3. Tracking streak with celebration tiers
//   4. Achievement milestones with confetti
//   5. Daily inspiration quotes (45+ rotating)
//   6. Mini confetti & emoji rain celebrations
//   7. Weekend/month-end/salary-day awareness
//   8. Transfer & adjustment positivity

// ── Tanglish Greetings ───────────────────────────────────────────────────

const GREETINGS = {
  morning: [
    { text: "Kalai Vanakkam", emoji: "☀️", sub: "Innikku oru nalla naal!" },
    { text: "Good Morning", emoji: "🌅", sub: "Fresh start, fresh budget!" },
    { text: "Rise & Shine", emoji: "🌤️", sub: "Nalla morning, nalla plan!" },
    { text: "Suprabhatham", emoji: "🪷", sub: "Innikku smart-a manage pannunga!" },
    { text: "Vanakkam", emoji: "🙏", sub: "Pudhusa oru naal, pudhusa oru thodakkam!" },
  ],
  afternoon: [
    { text: "Nalla irukka", emoji: "🌤️", sub: "Budget-ku ulle irukka, super!" },
    { text: "Good Afternoon", emoji: "☀️", sub: "Half day done, going strong!" },
    { text: "Keep Going", emoji: "💪", sub: "Nee nalla track-la irukka!" },
    { text: "Afternoon Vibes", emoji: "✌️", sub: "Spending under control — chill pannu!" },
  ],
  evening: [
    { text: "Maalai Vanakkam", emoji: "🌆", sub: "Nalla manage pannittu irukka!" },
    { text: "Good Evening", emoji: "🌇", sub: "Innikku nalla day!" },
    { text: "Almost Done", emoji: "🌙", sub: "Oru naal ore success!" },
    { text: "Evening Star", emoji: "⭐", sub: "Innikku un expenses neat-a irukku!" },
  ],
  night: [
    { text: "Good Night", emoji: "🌙", sub: "Innikku smart-a spend panneenga!" },
    { text: "Rest Well", emoji: "✨", sub: "Naalaikku innum nalla manage pannalaam!" },
    { text: "Sweet Dreams", emoji: "🌟", sub: "Innikku nalla day, naalaikku innum better!" },
    { text: "Nalla Thoongu", emoji: "😴", sub: "Un budget safe-a irukku, tension-free sleep!" },
  ],
};

// Weekend-specific sub-messages (overlay on top of greeting)
const WEEKEND_SUBS = [
  "Weekend vibes! 🎉 Relax pannu, track pannu!",
  "Weekend-la spending irukum — just track it, no guilt! 🏖️",
  "Happy weekend! Enjoy responsibly 😊",
  "Weekend = rest + smart spending! 🌴",
];

// Month-end sub-messages (last 3 days of month)
const MONTH_END_SUBS = [
  "Month ending! Un discipline was solid 💪",
  "Month-end close — nee nalla manage panneenga! 📊",
  "Almost new month! Fresh budget loading... 🔄",
];

// Monday motivation
const MONDAY_SUBS = [
  "Monday motivation! New week, new savings goals 🚀",
  "Fresh week start — nalla budget plan pannu! 💡",
];

/**
 * Get a contextual Tanglish greeting based on time of day.
 * Uses a seeded random (day-based) so the greeting stays consistent
 * throughout the session but changes each day.
 *
 * @param {string} [name]  user's display name
 * @returns {{ text: string, emoji: string, sub: string, fullGreeting: string, period: string }}
 */
export function getPositiveGreeting(name) {
  const now = new Date();
  const hour = now.getHours();
  const dayOfWeek = now.getDay(); // 0=Sun, 6=Sat
  const dayOfMonth = now.getDate();
  const daysInMonth = new Date(now.getFullYear(), now.getMonth() + 1, 0).getDate();

  let period;
  if (hour < 6) period = "night";
  else if (hour < 12) period = "morning";
  else if (hour < 17) period = "afternoon";
  else if (hour < 21) period = "evening";
  else period = "night";

  const pool = GREETINGS[period];
  // Day-seeded index so the greeting stays consistent within a session
  const dayOfYear = Math.floor((Date.now() - new Date(now.getFullYear(), 0, 0).getTime()) / 86400000);
  const idx = dayOfYear % pool.length;
  const g = { ...pool[idx] };

  // Context-aware sub-message overlays
  if (dayOfWeek === 0 || dayOfWeek === 6) {
    g.sub = WEEKEND_SUBS[dayOfYear % WEEKEND_SUBS.length];
  } else if (dayOfWeek === 1) {
    g.sub = MONDAY_SUBS[dayOfYear % MONDAY_SUBS.length];
  } else if (dayOfMonth >= daysInMonth - 2) {
    g.sub = MONTH_END_SUBS[dayOfYear % MONTH_END_SUBS.length];
  }

  const displayName = name || "";
  const fullGreeting = displayName ? `${g.text}, ${displayName}! ${g.emoji}` : `${g.text}! ${g.emoji}`;

  return { ...g, fullGreeting, period };
}

// ── Smart Post-Entry Messages ─────────────────────────────────────────────
// Contextual, encouraging messages after every expense entry.
// EVERY scenario is positive — even "over budget" gets encouragement.

/**
 * Get an encouraging message after logging a transaction.
 *
 * @param {object} opts
 * @param {"credit"|"debit"|"transfer"} opts.type  transaction type
 * @param {number} opts.amount  transaction amount
 * @param {string} [opts.category]  expense category
 * @param {number} opts.todayCount  number of entries today
 * @param {number} opts.monthSpent  total spent this month
 * @param {number} opts.monthBudget  total budget this month (0 if no budget)
 * @param {number} opts.streak  current tracking streak in days
 * @returns {{ message: string, type: "success"|"info" }}
 */
export function getPostEntryMessage(opts) {
  const { type, amount, category, todayCount, monthSpent, monthBudget, streak } = opts;

  // Transfer entries
  if (type === "transfer") {
    const transferMsgs = [
      "🔄 Transfer done! Accounts balanced nicely!",
      "💫 Money moved! Nalla organize pannunga!",
      "✅ Transfer tracked! Clean accounting!",
    ];
    return { message: transferMsgs[Math.floor(Math.random() * transferMsgs.length)], type: "success" };
  }

  // Income entries — with amount-aware tiers
  if (type === "credit") {
    if (amount >= 50000) return { message: "🎉 Massive varavu! Nee rocking! Smart-a invest pannu!", type: "success" };
    if (amount >= 10000) return { message: "💰 Nalla varavu! Smart-a plan pannu!", type: "success" };
    if (amount >= 1000) return { message: "💚 Good income! Nalla manage pannunga!", type: "success" };
    return { message: "💚 Every income counts! Tracked! ✅", type: "success" };
  }

  // Streak celebration (first entry on a streak day — check BEFORE generic first-entry)
  if (streak >= 30 && todayCount === 1) {
    return { message: `💎 ${streak}-day streak! Nee oru legend da! 👑`, type: "success" };
  }
  if (streak >= 7 && todayCount === 1) {
    return { message: `🔥 ${streak}-day streak! Consistency is key!`, type: "success" };
  }
  if (streak >= 3 && todayCount === 1) {
    return { message: `⚡ ${streak}-day streak building! Keep it up!`, type: "success" };
  }

  // First entry of the day (non-streak)
  if (todayCount === 1) {
    const firstEntryMsgs = [
      "🚀 Innikku first entry! Nalla start!",
      "🌟 Day started with tracking — awesome!",
      "✨ First entry done! Un day starts smart!",
    ];
    return { message: firstEntryMsgs[Math.floor(Math.random() * firstEntryMsgs.length)], type: "success" };
  }

  // Milestone entry counts (5th, 10th, etc.)
  if (todayCount === 5) {
    return { message: "🎯 5 entries today! Detail master! 📊", type: "success" };
  }
  if (todayCount === 10) {
    return { message: "🏆 10 entries! Nee full detail mode-la irukka!", type: "success" };
  }

  // Category-specific positive messages (3 options each for more variety)
  const categoryMessages = {
    Food: [
      "🍽️ Nalla sappaadu, nalla health!",
      "🥗 Food tracked! Smart choice!",
      "🍛 Sappaadu expense noted — health is wealth!",
    ],
    Groceries: [
      "🛒 Groceries noted! Nalla plan!",
      "🏪 Smart shopping!",
      "🥦 Groceries tracked — kitchen stocked, budget checked!",
    ],
    Transport: [
      "🚗 Travel tracked! Miles ahead!",
      "🛵 On the move, on track!",
      "🚌 Transport noted — nee poi varuvathu important!",
    ],
    Health: [
      "💊 Health is wealth! Nalla investment!",
      "🏥 Taking care = smart money!",
      "🩺 Health expense = life investment! No guilt!",
    ],
    Bills: [
      "📋 Bill paid, tension free!",
      "✅ One less bill to worry about!",
      "🧾 Bill settled! Stress-free month continues!",
    ],
    Shopping: [
      "🛍️ Tracked! Awareness is control!",
      "🎯 Smart shopper!",
      "🛒 Shopping done, tracked — nee responsible!",
    ],
    Education: [
      "📚 Knowledge is the best investment!",
      "🎓 Investing in yourself!",
      "🧠 Education spend = future returns! Best ROI!",
    ],
    Entertainment: [
      "🎬 Entertainment is important too!",
      "😊 Balance is key — enjoy life!",
      "🎭 Fun is part of living well! Tracked!",
    ],
    Rent: ["🏠 Rent paid — roof over head secured!", "🏡 Home sweet home! Essential expense tracked!"],
    EMI: ["🏦 EMI on time — credit score loves you!", "💳 EMI tracked! Responsible borrowing! 👍"],
    Investment: ["📈 Investing! Future-nee romba rich aaguvaa!", "🌱 Money planted — watch it grow!"],
    Utilities: ["💡 Utilities paid — basic needs covered!", "🔌 Electricity, water — essentials handled!"],
    Gift: ["🎁 Gift giving = spreading joy! Beautiful!", "💝 Generosity tracked — nalla manam irukku!"],
    Other: ["📝 Tracked! Nee miss pannala, super!", "✅ Every expense deserves to be noted!"],
  };

  if (category && categoryMessages[category]) {
    const msgs = categoryMessages[category];
    return { message: msgs[Math.floor(Math.random() * msgs.length)], type: "success" };
  }

  // Budget-aware messages (more tiers for nuance)
  if (monthBudget > 0) {
    const remaining = monthBudget - monthSpent;
    const pct = Math.round((monthSpent / monthBudget) * 100);

    if (remaining <= 0 && pct >= 150) {
      return {
        message: "🌈 Way over budget — but nee track pannra, that takes courage! Reset next month 💪",
        type: "info",
      };
    }
    if (remaining <= 0) {
      return {
        message: "📊 Budget crossed — but awareness is the first step! You've got this! 💪",
        type: "info",
      };
    }
    if (pct >= 90) {
      return { message: "⚠️ Budget almost full — but nee aware, that's what matters! 🧠", type: "info" };
    }
    if (pct >= 80) {
      return { message: "⚡ Budget 80%+ used — nee control panra, super!", type: "info" };
    }
    if (pct >= 50) {
      return { message: "📊 Half budget used — perfectly on track!", type: "success" };
    }
    if (pct <= 25) {
      return { message: "🌟 Under 25% budget used — incredible discipline!", type: "success" };
    }
    return { message: "💚 Still under 50% budget — excellent discipline!", type: "success" };
  }

  // Amount-aware messages (more granular)
  if (amount <= 50) return { message: "✨ Tiny expense tracked — attention to detail!", type: "success" };
  if (amount <= 100) return { message: "✨ Small expense, big awareness!", type: "success" };
  if (amount <= 500) return { message: "👍 Tracked! Every entry matters!", type: "success" };
  if (amount <= 2000) return { message: "📝 Noted! Nee track pannra, nalla irukku!", type: "success" };
  if (amount <= 5000) return { message: "💡 Big expense tracked — smart move being aware!", type: "success" };
  if (amount >= 10000) return { message: "🔔 Major expense logged! Brave & transparent! 💪", type: "info" };

  // Generic positive (more variety)
  const generic = [
    "📝 Noted! Nee track pannra, nalla irukku!",
    "✅ Saved! Awareness leads to savings!",
    "💪 Tracked! Nee nalla manage pannra!",
    "🌟 Entry added! Keep going!",
    "🎯 Tracked! Discipline irukku unnakkul!",
    "✨ One more tracked — un records eppo clean!",
  ];
  return { message: generic[Math.floor(Math.random() * generic.length)], type: "success" };
}

// ── Daily Inspiration Quotes ──────────────────────────────────────────────
// Rotating Tanglish/English quotes about money, life, and positivity.

const DAILY_QUOTES = [
  { quote: "Panam varum pogum, plan pannaalaa thangum 💡", author: "" },
  { quote: "Small savings today, big freedom tomorrow 🕊️", author: "" },
  { quote: "Track pannradhu thaan first step — nee already winning! 🏆", author: "" },
  { quote: "Budget is not restriction, it's liberation 🔓", author: "" },
  { quote: "Oru rupee save pannaalum, oru rupee earn pannadhu ku samam 💰", author: "" },
  { quote: "Consistency beats intensity — keep tracking! 📊", author: "" },
  { quote: "Financial peace isn't about how much — it's knowing where it goes 🧘", author: "" },
  { quote: "Innikku manage pannadhu, naalaikku freedom tharum ✨", author: "" },
  { quote: "Every expense you track is a step toward your goals 🎯", author: "" },
  { quote: "Money grows when you watch it — that's exactly what you're doing! 🌱", author: "" },
  { quote: "Awareness is 90% of financial wellness — nee already there! 💪", author: "" },
  { quote: "Spending smart > earning more — quality of life matters 🌈", author: "" },
  { quote: "No guilt, only growth — every day is a fresh start 🌅", author: "" },
  { quote: "Nee track pannradhu un family-kkum future-kkum 💚", author: "" },
  { quote: "One entry at a time, one day at a time — that's how wealth is built 🏗️", author: "" },
  { quote: "Budget pannradhu boring illa — it's your superpower! ⚡", author: "" },
  { quote: "Even billionaires track their money — nee correct path-la irukka 🛤️", author: "" },
  { quote: "Financial stress ah reduce panna best way: know your numbers 📱", author: "" },
  { quote: "Saving is not about deprivation — it's about priorities 🎯", author: "" },
  { quote: "Nee innikku log pannra habit, 10 years la lakhs save pannum 🏦", author: "" },
  { quote: "Control your money, or it will control you — nee boss! 👑", author: "" },
  { quote: "Comparison is the thief of joy — un pace, un race 🏃", author: "" },
  { quote: "Small leaks sink great ships — that's why tracking matters ⛵", author: "" },
  { quote: "Nee already doing what 90% of people don't — tracking! 🌟", author: "" },
  { quote: "Stress-free finances start with one simple habit — this one! 🧠", author: "" },
  { quote: "Porumaiyum plan-um iruntha, ethuvum saadhikkalaam 🙏", author: "" },
  { quote: "Don't save what's left after spending — spend what's left after saving 💎", author: "" },
  { quote: "Mutual respect for money = money respects you back 🤝", author: "" },
  { quote: "Celebrate small wins — every tracked day is a win! 🎉", author: "" },
  { quote: "Financial wellness is self-care — nee un-ku nalla seiyura! 💚", author: "" },
  { quote: "Thittam podu, theermanam edu — plan pannu, decide pannu 📋", author: "" },
  // ── New Enhanced Quotes ──
  { quote: "Panam oru tool — nee owner, panam servant! 🔧", author: "" },
  { quote: "Rich mindset = track, plan, grow. Nee athula first step-la irukka! 🧗", author: "" },
  { quote: "Un future self unakku thanks solluvaanga for this habit! 🙌", author: "" },
  { quote: "Stress illama spend panradhu = budget irukradhu. Nee set! 🎯", author: "" },
  { quote: "Oru nalla habit start panneenga — it compounds like interest! 📈", author: "" },
  { quote: "Panam varumbol plan pannu, pogumbol learn pannu 🎓", author: "" },
  { quote: "Nee un family-oda financial hero — silent-a protect pannra! 🦸", author: "" },
  { quote: "1% better every day = 37x better in a year! 🚀", author: "" },
  { quote: "Worry about money-a reduce panna oru vazhi — track it! That's you! ✅", author: "" },
  { quote: "Un app la irukra data = un financial wisdom! 📚", author: "" },
  { quote: "Overspend aanalum, nee honest-a track panneenga — respect! 🫡", author: "" },
  { quote: "Kadaisila namma discipline thaan namma-va kaappatrum 🛡️", author: "" },
  { quote: "Yaarum perfect illa — but tracking makes you better! 🌱", author: "" },
  { quote: "Weekend spending irukattum — nee track pannra, that's the difference! 🏖️", author: "" },
  { quote: "Namma vasathikku thakka vaazhkai — that's true wealth! 🏡", author: "" },
];

/**
 * Get today's inspiration quote (consistent per day).
 * @returns {{ quote: string, author: string }}
 */
export function getDailyQuote() {
  const dayOfYear = Math.floor((Date.now() - new Date(new Date().getFullYear(), 0, 0).getTime()) / 86400000);
  return DAILY_QUOTES[dayOfYear % DAILY_QUOTES.length];
}

// ── Tracking Streak ───────────────────────────────────────────────────────

/**
 * Calculate the current tracking streak (consecutive days with entries).
 *
 * @param {Array<{ dateKey: string, deleted?: boolean }>} expenses
 * @returns {{ streak: number, isActiveToday: boolean }}
 */
export function calculateStreak(expenses) {
  const activeDays = new Set(expenses.filter((e) => !e.deleted).map((e) => e.dateKey));

  const today = new Date();
  const todayKey = formatDateKey(today);
  const isActiveToday = activeDays.has(todayKey);

  let streak = 0;
  const d = new Date(today);

  // If no entry today, start counting from yesterday
  if (!isActiveToday) d.setDate(d.getDate() - 1);

  while (activeDays.has(formatDateKey(d))) {
    streak++;
    d.setDate(d.getDate() - 1);
  }

  return { streak, isActiveToday };
}

function formatDateKey(d) {
  return `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, "0")}-${String(d.getDate()).padStart(2, "0")}`;
}

/**
 * Get a streak celebration message.
 * @param {number} streak
 * @param {boolean} isActiveToday
 * @returns {{ emoji: string, text: string, level: "none"|"warm"|"hot"|"fire" }}
 */
export function getStreakDisplay(streak, isActiveToday) {
  if (streak === 0 && !isActiveToday) {
    return { emoji: "💫", text: "Start your streak today!", level: "none" };
  }
  if (streak === 0 && isActiveToday) {
    return { emoji: "🌱", text: "Day 1 — great start!", level: "warm" };
  }
  if (streak < 3) return { emoji: "⚡", text: `${streak}-day streak`, level: "warm" };
  if (streak < 7) return { emoji: "🔥", text: `${streak}-day streak!`, level: "hot" };
  if (streak < 14) return { emoji: "🔥", text: `${streak}-day streak! On fire!`, level: "fire" };
  if (streak < 30) return { emoji: "💎", text: `${streak}-day streak! Unstoppable!`, level: "fire" };
  if (streak < 60) return { emoji: "🏆", text: `${streak}-day streak! Legend!`, level: "fire" };
  if (streak < 100) return { emoji: "👑", text: `${streak} days! You're royalty!`, level: "fire" };
  if (streak < 365) return { emoji: "🐐", text: `${streak}-day streak! GOAT!`, level: "fire" };
  return { emoji: "🌟", text: `${streak} days! Absolutely insane! 🐐👑`, level: "fire" };
}

// ── Achievement Milestones ────────────────────────────────────────────────

/**
 * @typedef {{ id: string, emoji: string, title: string, description: string }} Achievement
 */

const MILESTONES = [
  {
    id: "first_entry",
    emoji: "🌱",
    title: "First Step",
    description: "Logged your first expense!",
    check: (s) => s.totalEntries >= 1,
  },
  {
    id: "ten_entries",
    emoji: "📝",
    title: "Getting Started",
    description: "10 expenses tracked!",
    check: (s) => s.totalEntries >= 10,
  },
  {
    id: "fifty_entries",
    emoji: "⭐",
    title: "Half Century",
    description: "50 expenses tracked!",
    check: (s) => s.totalEntries >= 50,
  },
  {
    id: "century",
    emoji: "💯",
    title: "Century!",
    description: "100 expenses tracked!",
    check: (s) => s.totalEntries >= 100,
  },
  {
    id: "five_hundred",
    emoji: "🏆",
    title: "500 Club",
    description: "500 expenses tracked!",
    check: (s) => s.totalEntries >= 500,
  },
  {
    id: "thousand",
    emoji: "👑",
    title: "1K Legend",
    description: "1000 expenses tracked! Unbelievable!",
    check: (s) => s.totalEntries >= 1000,
  },
  {
    id: "week_streak",
    emoji: "🔥",
    title: "Week Warrior",
    description: "7-day tracking streak!",
    check: (s) => s.streak >= 7,
  },
  {
    id: "two_week_streak",
    emoji: "⚡",
    title: "Fortnight Force",
    description: "14-day tracking streak!",
    check: (s) => s.streak >= 14,
  },
  {
    id: "month_streak",
    emoji: "💎",
    title: "Monthly Master",
    description: "30-day tracking streak!",
    check: (s) => s.streak >= 30,
  },
  {
    id: "quarter_streak",
    emoji: "🐐",
    title: "Quarter GOAT",
    description: "90-day tracking streak!",
    check: (s) => s.streak >= 90,
  },
  {
    id: "under_budget",
    emoji: "🎯",
    title: "Budget Boss",
    description: "Full month under budget!",
    check: (s) => s.underBudgetMonth,
  },
  {
    id: "savings_30",
    emoji: "💰",
    title: "Super Saver",
    description: "30%+ savings rate this month!",
    check: (s) => s.savingsRate >= 30,
  },
  {
    id: "savings_50",
    emoji: "🏦",
    title: "Savings King",
    description: "50%+ savings rate — incredible!",
    check: (s) => s.savingsRate >= 50,
  },
  {
    id: "no_spend_3",
    emoji: "🧘",
    title: "Zen Mode",
    description: "3 no-spend days in a row!",
    check: (s) => s.noSpendStreak >= 3,
  },
  {
    id: "no_spend_7",
    emoji: "🧘‍♂️",
    title: "Monk Mode",
    description: "7 no-spend days in a row!",
    check: (s) => s.noSpendStreak >= 7,
  },
  {
    id: "ten_entries_day",
    emoji: "📊",
    title: "Detail King",
    description: "10+ entries in a single day!",
    check: (s) => s.maxEntriesInDay >= 10,
  },
];

/**
 * Check which milestones are newly achieved.
 *
 * @param {object} stats — current user stats
 * @param {Set<string>} alreadyEarned — IDs of previously earned milestones
 * @returns {Achievement[]} newly earned milestones
 */
export function checkMilestones(stats, alreadyEarned) {
  return MILESTONES.filter((m) => !alreadyEarned.has(m.id) && m.check(stats));
}

/**
 * Get all milestone definitions with earned status.
 * @param {Set<string>} earned
 * @returns {Array<Achievement & { earned: boolean }>}
 */
export function getAllMilestones(earned) {
  return MILESTONES.map((m) => ({ ...m, earned: earned.has(m.id) }));
}

// ── Positive Stats Reframing ──────────────────────────────────────────────
// Reframe every financial scenario positively.

/**
 * Get a positive subtitle for the savings rate display.
 *
 * @param {number} savingsRate — percentage (can be negative)
 * @param {number} savingsAmount — amount saved/overspent
 * @param {number} income — total income
 * @returns {{ text: string, color: string, emoji: string }}
 */
export function getPositiveSavingsMessage(savingsRate, savingsAmount, income) {
  if (income <= 0) {
    return { text: "Add income to see your savings power! 💪", color: "", emoji: "📊" };
  }
  if (savingsRate >= 50) {
    return { text: `Incredible! ${formatINR(savingsAmount)} saved! 🌟`, color: "var(--color-success)", emoji: "🏆" };
  }
  if (savingsRate >= 30) {
    return { text: `Great discipline! ${formatINR(savingsAmount)} saved!`, color: "var(--color-success)", emoji: "💪" };
  }
  if (savingsRate >= 10) {
    return { text: `Good progress! ${formatINR(savingsAmount)} saved`, color: "var(--color-success)", emoji: "👍" };
  }
  if (savingsRate >= 0) {
    return { text: "Every rupee saved counts! 🌱", color: "", emoji: "🌱" };
  }
  // Over budget / negative savings — STILL POSITIVE
  if (savingsRate >= -10) {
    return { text: "Almost there! Just a little adjustment needed 💡", color: "var(--color-warning)", emoji: "⚡" };
  }
  if (savingsRate >= -30) {
    return { text: "Awareness is power — you know, you'll adjust! 💪", color: "var(--color-warning)", emoji: "🔄" };
  }
  return { text: "Tough month, but tomorrow is a fresh start! 🌅", color: "var(--color-warning)", emoji: "🌈" };
}

/**
 * Get a positive message for "today's expense" stat.
 * @param {number} todayExpense
 * @param {number} avgDaily — average daily spend
 * @returns {{ text: string, emoji: string }}
 */
export function getTodayMessage(todayExpense, avgDaily) {
  if (todayExpense === 0) {
    // Day-seeded variety for no-spend messages
    const noSpendMsgs = [
      { text: "No-spend day! 🧘 Super save!", emoji: "🧘" },
      { text: "Zero spend! Un wallet thanks sonnuchu! 👛", emoji: "💫" },
      { text: "No expenses today — discipline level: max! 💪", emoji: "🌟" },
    ];
    const dayIdx = new Date().getDate() % noSpendMsgs.length;
    return noSpendMsgs[dayIdx];
  }
  if (avgDaily > 0 && todayExpense < avgDaily * 0.3) {
    return { text: "Barely spent! Incredible control! 🏆", emoji: "🏆" };
  }
  if (avgDaily > 0 && todayExpense < avgDaily * 0.5) {
    return { text: "Way below average — great control!", emoji: "🌟" };
  }
  if (avgDaily > 0 && todayExpense < avgDaily) {
    return { text: "Below your daily average 👍", emoji: "✅" };
  }
  if (avgDaily > 0 && todayExpense < avgDaily * 1.5) {
    return { text: "Close to average — you're on track!", emoji: "📊" };
  }
  if (avgDaily > 0 && todayExpense < avgDaily * 2) {
    return { text: "Above average — but you're aware of it! 💡", emoji: "💡" };
  }
  return { text: "Busy spending day — that's okay! Tomorrow is fresh! 🌅", emoji: "💫" };
}

// ── Mini Confetti ─────────────────────────────────────────────────────────
// Lightweight confetti burst for celebrations (milestones, streaks).

const CONFETTI_COLORS = ["#FF6B6B", "#4ECDC4", "#45B7D1", "#96CEB4", "#FFEAA7", "#DDA0DD", "#98D8C8", "#F7DC6F"];

/**
 * Trigger a confetti burst animation.
 * Each burst is tagged with a unique ID so concurrent bursts don't
 * accidentally remove each other's elements during cleanup.
 * @param {HTMLElement} [container] — element to anchor to (defaults to body)
 * @param {number} [count=30] — number of confetti pieces
 */
export function miniConfetti(container, count = 30) {
  const target = container || document.body;
  const burstId = `confetti-${Date.now()}-${Math.random().toString(36).slice(2, 6)}`;
  const rect = container
    ? container.getBoundingClientRect()
    : { left: window.innerWidth / 2, top: window.innerHeight / 3, width: 0, height: 0 };
  const frag = document.createDocumentFragment();

  for (let i = 0; i < count; i++) {
    const piece = document.createElement("div");
    piece.className = "mini-confetti";
    piece.dataset.burstId = burstId;
    const color = CONFETTI_COLORS[Math.floor(Math.random() * CONFETTI_COLORS.length)];
    const size = 4 + Math.random() * 6;
    const angle = Math.random() * 360;
    const velocity = 50 + Math.random() * 100;
    const dx = Math.cos((angle * Math.PI) / 180) * velocity;
    const dy = Math.sin((angle * Math.PI) / 180) * velocity - 50; // bias upward

    piece.style.cssText = `
      position: fixed;
      left: ${rect.left + rect.width / 2}px;
      top: ${rect.top + rect.height / 2}px;
      width: ${size}px;
      height: ${size}px;
      background: ${color};
      border-radius: ${Math.random() > 0.5 ? "50%" : "2px"};
      pointer-events: none;
      z-index: 10000;
      animation: miniConfettiPop ${0.6 + Math.random() * 0.4}s ease-out forwards;
      --dx: ${dx}px;
      --dy: ${dy}px;
      --rot: ${Math.random() * 720 - 360}deg;
    `;
    frag.appendChild(piece);
  }

  target.appendChild(frag);
  // Cleanup only this burst's elements after animation
  setTimeout(() => {
    target.querySelectorAll(`.mini-confetti[data-burst-id="${burstId}"]`).forEach((el) => el.remove());
  }, 1200);
}

/**
 * Emoji rain — a fun celebration for big milestones.
 * Drops emoji from top of screen. Each rain is tagged with a unique class
 * for reliable cleanup that won't interfere with concurrent rains.
 * @param {string} emoji — the emoji to rain
 * @param {number} [count=12] — number of drops
 */
export function emojiRain(emoji = "🎉", count = 12) {
  const rainId = `rain-${Date.now()}-${Math.random().toString(36).slice(2, 6)}`;
  const frag = document.createDocumentFragment();
  for (let i = 0; i < count; i++) {
    const drop = document.createElement("div");
    drop.textContent = emoji;
    drop.className = `emoji-rain-drop ${rainId}`;
    const left = 5 + Math.random() * 90;
    const delay = Math.random() * 0.8;
    const duration = 1.5 + Math.random() * 1;
    const size = 1 + Math.random() * 0.6;
    drop.style.cssText = `
      position: fixed;
      top: -40px;
      left: ${left}%;
      font-size: ${size}rem;
      pointer-events: none;
      z-index: 10001;
      animation: emojiDrop ${duration}s ease-in ${delay}s forwards;
      opacity: 0;
    `;
    frag.appendChild(drop);
  }
  document.body.appendChild(frag);
  setTimeout(() => {
    document.body.querySelectorAll(`.${rainId}`).forEach((el) => el.remove());
  }, 3500);
}

// ── Weekly Summary ───────────────────────────────────────────────────────
// Generates a celebration-worthy weekly recap card for the dashboard.
// Shows on Sunday evening (after 5 PM) through Monday end-of-day,
// so the user gets a satisfying "week in review" feeling.

/**
 * Compute weekly summary stats for the current (ending) week.
 *
 * @param {Array<{ dateKey: string, amount: number|string, type: string, category?: string, deleted?: boolean }>} expenses
 * @returns {{ show: boolean, weekSpent: number, weekIncome: number, entryCount: number,
 *             daysTracked: number, topCategory: string|null, topCategoryAmount: number,
 *             avgDaily: number, perfectWeek: boolean, comparedToLastWeek: number|null,
 *             weekLabel: string, encouragement: string, emoji: string }}
 */
export function getWeeklySummary(expenses) {
  const now = new Date();
  const dayOfWeek = now.getDay(); // 0=Sun, 6=Sat
  const hour = now.getHours();

  // Show only on Sunday 5PM+ or Monday any time
  const isSundayEvening = dayOfWeek === 0 && hour >= 17;
  const isMonday = dayOfWeek === 1;
  if (!isSundayEvening && !isMonday) {
    return { show: false };
  }

  const active = expenses.filter((e) => !e.deleted);

  // ── Compute the "review week" = Mon–Sun ending today (or yesterday if Monday)
  const refDate = new Date(now);
  if (isMonday) refDate.setDate(refDate.getDate() - 1); // go back to Sunday

  // Find Monday of the review week
  const mondayOffset = refDate.getDay() === 0 ? 6 : refDate.getDay() - 1;
  const weekStart = new Date(refDate);
  weekStart.setDate(weekStart.getDate() - mondayOffset);
  weekStart.setHours(0, 0, 0, 0);

  const weekEnd = new Date(weekStart);
  weekEnd.setDate(weekEnd.getDate() + 6);
  weekEnd.setHours(23, 59, 59, 999);

  const weekStartKey = formatDateKey(weekStart);
  const weekEndKey = formatDateKey(weekEnd);

  const weekLabel = `${weekStart.getDate()} ${weekStart.toLocaleString("en", { month: "short" })} – ${weekEnd.getDate()} ${weekEnd.toLocaleString("en", { month: "short" })}`;

  // Filter this week's expenses
  const weekExpenses = active.filter((e) => e.dateKey >= weekStartKey && e.dateKey <= weekEndKey);

  // Can't show a recap with zero entries
  if (weekExpenses.length === 0) return { show: false };

  // Split debits and credits
  const debits = weekExpenses.filter((e) => {
    const t = (e.type || "").toLowerCase();
    return t === "debit" || t === "expense";
  });
  const credits = weekExpenses.filter((e) => {
    const t = (e.type || "").toLowerCase();
    return t === "credit" || t === "income";
  });

  const weekSpent = debits.reduce((s, e) => s + (Number(e.amount) || 0), 0);
  const weekIncome = credits.reduce((s, e) => s + (Number(e.amount) || 0), 0);
  const entryCount = weekExpenses.length;

  // Days tracked this week (unique dateKeys)
  const daysSet = new Set(weekExpenses.map((e) => e.dateKey));
  const daysTracked = daysSet.size;
  const perfectWeek = daysTracked === 7;

  // Top spending category
  const catMap = {};
  for (const e of debits) {
    const cat = e.category || "Other";
    catMap[cat] = (catMap[cat] || 0) + (Number(e.amount) || 0);
  }
  let topCategory = null;
  let topCategoryAmount = 0;
  for (const [cat, amt] of Object.entries(catMap)) {
    if (amt > topCategoryAmount) {
      topCategory = cat;
      topCategoryAmount = amt;
    }
  }

  // Daily average this week
  const avgDaily = daysTracked > 0 ? weekSpent / daysTracked : 0;

  // ── Compare with last week (% change)
  const prevWeekStart = new Date(weekStart);
  prevWeekStart.setDate(prevWeekStart.getDate() - 7);
  const prevWeekEnd = new Date(weekEnd);
  prevWeekEnd.setDate(prevWeekEnd.getDate() - 7);
  const prevStartKey = formatDateKey(prevWeekStart);
  const prevEndKey = formatDateKey(prevWeekEnd);

  const prevDebits = active.filter((e) => {
    const t = (e.type || "").toLowerCase();
    return (t === "debit" || t === "expense") && e.dateKey >= prevStartKey && e.dateKey <= prevEndKey;
  });
  const prevWeekSpent = prevDebits.reduce((s, e) => s + (Number(e.amount) || 0), 0);
  const comparedToLastWeek = prevWeekSpent > 0
    ? Math.round(((weekSpent - prevWeekSpent) / prevWeekSpent) * 100)
    : null;

  // ── Encouragement message (always positive)
  let encouragement, emoji;

  if (perfectWeek) {
    encouragement = "🌟 Perfect week! All 7 days tracked — you're a tracking machine!";
    emoji = "🏆";
  } else if (daysTracked >= 5) {
    encouragement = `💪 ${daysTracked}/7 days tracked — solid discipline!`;
    emoji = "🔥";
  } else if (daysTracked >= 3) {
    encouragement = `📈 ${daysTracked}/7 days — building a great habit!`;
    emoji = "⚡";
  } else {
    encouragement = `🌱 ${daysTracked}/7 days — every day you track is a win!`;
    emoji = "✨";
  }

  if (comparedToLastWeek !== null) {
    if (comparedToLastWeek < -20) {
      encouragement += " Spent way less than last week — 🎉 amazing control!";
    } else if (comparedToLastWeek < 0) {
      encouragement += " Spending down from last week — keep it up! 👏";
    } else if (comparedToLastWeek < 20) {
      encouragement += " Spending similar to last week — steady and stable! ⚖️";
    }
    // Don't add negative message for spending more — stay positive
  }

  return {
    show: true,
    weekSpent,
    weekIncome,
    entryCount,
    daysTracked,
    topCategory,
    topCategoryAmount,
    avgDaily,
    perfectWeek,
    comparedToLastWeek,
    weekLabel,
    encouragement,
    emoji,
  };
}

// ── Monthly Recap ────────────────────────────────────────────────────────
// Shows on the 1st–3rd of each month, summarizing the previous month.

/**
 * Compute monthly recap stats for the previous month.
 *
 * @param {Array<{ dateKey: string, amount: number|string, type: string, category?: string, deleted?: boolean }>} expenses
 * @returns {{ show: boolean, monthSpent: number, monthIncome: number, savings: number,
 *             savingsRate: number, entryCount: number, daysTracked: number, totalDays: number,
 *             topCategory: string|null, topCategoryAmount: number, avgDaily: number,
 *             monthName: string, year: number, encouragement: string, emoji: string,
 *             comparedToPrevMonth: number|null }}
 */
export function getMonthlySummary(expenses) {
  const now = new Date();
  const dayOfMonth = now.getDate();

  // Show only on 1st–3rd of the month
  if (dayOfMonth > 3) return { show: false };

  const active = expenses.filter((e) => !e.deleted);

  // Previous month's boundaries
  const prevMonthDate = new Date(now.getFullYear(), now.getMonth() - 1, 1);
  const prevYear = prevMonthDate.getFullYear();
  const prevMonth = prevMonthDate.getMonth(); // 0-indexed
  const totalDays = new Date(prevYear, prevMonth + 1, 0).getDate();
  const monthKey = `${prevYear}-${String(prevMonth + 1).padStart(2, "0")}`;
  const monthName = prevMonthDate.toLocaleString("en", { month: "long" });

  // Filter previous month's expenses
  const monthExpenses = active.filter((e) => String(e.dateKey).startsWith(monthKey));
  if (monthExpenses.length === 0) return { show: false };

  const debits = monthExpenses.filter((e) => {
    const t = (e.type || "").toLowerCase();
    return t === "debit" || t === "expense";
  });
  const credits = monthExpenses.filter((e) => {
    const t = (e.type || "").toLowerCase();
    return t === "credit" || t === "income";
  });

  const monthSpent = debits.reduce((s, e) => s + (Number(e.amount) || 0), 0);
  const monthIncome = credits.reduce((s, e) => s + (Number(e.amount) || 0), 0);
  const savings = monthIncome - monthSpent;
  const savingsRate = monthIncome > 0 ? Math.round((savings / monthIncome) * 100) : 0;
  const entryCount = monthExpenses.length;

  const daysSet = new Set(monthExpenses.map((e) => e.dateKey));
  const daysTracked = daysSet.size;

  // Top category
  const catMap = {};
  for (const e of debits) {
    const cat = e.category || "Other";
    catMap[cat] = (catMap[cat] || 0) + (Number(e.amount) || 0);
  }
  let topCategory = null, topCategoryAmount = 0;
  for (const [cat, amt] of Object.entries(catMap)) {
    if (amt > topCategoryAmount) { topCategory = cat; topCategoryAmount = amt; }
  }

  const avgDaily = daysTracked > 0 ? monthSpent / daysTracked : 0;

  // Compare with the month before
  const twoMonthsAgo = new Date(prevYear, prevMonth - 1, 1);
  const twoMonthKey = `${twoMonthsAgo.getFullYear()}-${String(twoMonthsAgo.getMonth() + 1).padStart(2, "0")}`;
  const prevPrevDebits = active.filter((e) => {
    const t = (e.type || "").toLowerCase();
    return (t === "debit" || t === "expense") && String(e.dateKey).startsWith(twoMonthKey);
  });
  const prevPrevSpent = prevPrevDebits.reduce((s, e) => s + (Number(e.amount) || 0), 0);
  const comparedToPrevMonth = prevPrevSpent > 0
    ? Math.round(((monthSpent - prevPrevSpent) / prevPrevSpent) * 100)
    : null;

  // Encouragement
  let encouragement, emoji;
  if (savingsRate >= 30) {
    encouragement = `🌟 ${savingsRate}% saved! Outstanding financial discipline!`;
    emoji = "🏆";
  } else if (savingsRate >= 15) {
    encouragement = `💪 ${savingsRate}% saved — solid month!`;
    emoji = "🔥";
  } else if (savingsRate > 0) {
    encouragement = `🌱 ${savingsRate}% saved — every bit counts!`;
    emoji = "✨";
  } else if (monthIncome > 0) {
    encouragement = "📊 Fresh month ahead — new opportunities to save!";
    emoji = "💫";
  } else {
    encouragement = "📊 Great tracking! Knowing your spending is the first step.";
    emoji = "💡";
  }

  if (daysTracked >= totalDays - 2) {
    encouragement += ` Almost perfect tracking — ${daysTracked}/${totalDays} days! 🎯`;
  }

  return {
    show: true, monthSpent, monthIncome, savings, savingsRate, entryCount,
    daysTracked, totalDays, topCategory, topCategoryAmount, avgDaily,
    monthName, year: prevYear, encouragement, emoji, comparedToPrevMonth,
  };
}

// ── Helpers ───────────────────────────────────────────────────────────────

function formatINR(amount) {
  return new Intl.NumberFormat("en-IN", {
    style: "currency",
    currency: "INR",
    maximumFractionDigits: 0,
  }).format(amount);
}
