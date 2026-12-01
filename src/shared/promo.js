// Promo system (2.4.14, auto-switch 2.4.22): the popup shows the promo
// whose window covers today, and retires it by itself when it ends.
// James decides the dates once a year: he only edits PROMO_CALENDAR
// below (one entry per promo: id, Dodo code, discount, icon, begin, end,
// and the locale key for the event name). Nothing else changes:
//   - the banner HTML/JS, promo_body / promo_button templates, and the
//     copy + checkout wiring are shared and never change.
//   - promo_body / promo_button take the code and discount from the
//     active promo ($1 placeholders), so they never need re-translating.
//   - each promo has its own promo_title_* locale key (event name +
//     "$1% off Pro"), so the banner names the sale in the user's
//     language; the generic promo_title key is gone.
//   - icon is a field here (2.4.20), not in the locale strings, so each
//     sale gets its own icon — e.g. 🎄 for Christmas, 🧧 for Lunar New
//     Year, 🎃 for Halloween. The popup prepends it to the title.
// The banner launches by itself at begin and changes back by itself at
// end (local time): it shows only while begin <= now < end. Between
// promos (e.g. Dec 1–23, 2026) no promo is active and the banner hides.
// The Dodo code for each promo starts a day earlier than begin and
// expires the day after end, in UTC, so it works through the whole
// promo in every timezone; begin/end here are the local banner dates
// (end is the day after the last day).
export const PROMO_CALENDAR = [
  { id: 'holiday-season-2026', code: 'HOLIDAY26', discount: 50, icon: '🎄', titleKey: 'promo_title_holiday_season_2026', begin: new Date(2026, 11, 24), end: new Date(2027, 0, 3) },
  { id: 'lunar-new-year-2027', code: 'LUNAR50', discount: 50, icon: '🧧', titleKey: 'promo_title_lunar_new_year_2027', begin: new Date(2027, 1, 1), end: new Date(2027, 1, 9) },
  { id: 'valentines-day-2027', code: 'VALENTINE30', discount: 30, icon: '💝', titleKey: 'promo_title_valentines_day_2027', begin: new Date(2027, 1, 10), end: new Date(2027, 1, 15) },
  { id: 'easter-2027', code: 'EASTER30', discount: 30, icon: '🐣', titleKey: 'promo_title_easter_2027', begin: new Date(2027, 2, 24), end: new Date(2027, 2, 30) },
  { id: 'golden-week-2027', code: 'GOLDEN40', discount: 40, icon: '🎏', titleKey: 'promo_title_golden_week_2027', begin: new Date(2027, 3, 29), end: new Date(2027, 4, 6) },
  { id: 'summer-sales-2027', code: 'SUMMER30', discount: 30, icon: '☀️', titleKey: 'promo_title_summer_sales_2027', begin: new Date(2027, 6, 1), end: new Date(2027, 7, 1) },
  { id: 'mid-autumn-2027', code: 'MOON30', discount: 30, icon: '🥮', titleKey: 'promo_title_mid_autumn_2027', begin: new Date(2027, 8, 13), end: new Date(2027, 8, 17) },
  { id: 'diwali-2027', code: 'DIWALI40', discount: 40, icon: '🪔', titleKey: 'promo_title_diwali_2027', begin: new Date(2027, 9, 27), end: new Date(2027, 9, 30) },
  { id: 'halloween-2027', code: 'HALLOWEEN30', discount: 30, icon: '🎃', titleKey: 'promo_title_halloween_2027', begin: new Date(2027, 9, 30), end: new Date(2027, 10, 1) },
  { id: 'singles-day-2027', code: 'SINGLES30', discount: 30, icon: '🛍️', titleKey: 'promo_title_singles_day_2027', begin: new Date(2027, 10, 8), end: new Date(2027, 10, 13) },
  { id: 'black-friday-2027', code: 'FRIDAY50', discount: 50, icon: '🏷️', titleKey: 'promo_title_black_friday_2027', begin: new Date(2027, 10, 24), end: new Date(2027, 10, 28) },
  { id: 'holiday-season-2027', code: 'HOLIDAY50', discount: 50, icon: '🎄', titleKey: 'promo_title_holiday_season_2027', begin: new Date(2027, 11, 24), end: new Date(2028, 0, 3) },
];

// True while the promo is live (local time). Pure, so the harness can
// test it without a DOM or chrome APIs.
export function promoActive(promo, now) {
  return !!promo && promo.begin instanceof Date && promo.end instanceof Date &&
    now >= promo.begin && now < promo.end;
}

// The promo live right now (local time), or null when none is. The
// calendar never overlaps (Diwali ends on Diwali day, Halloween starts
// the next day), so at most one entry matches. Pure, for the harness.
export function getActivePromo(calendar, now) {
  if (!Array.isArray(calendar)) return null;
  for (const promo of calendar) {
    if (promoActive(promo, now)) return promo;
  }
  return null;
}
