/*
 * Pure balance calculator mirroring lib/model/user_allowance.js (UserAllowance)
 * for a given manual adjustment and personal adjustment. No dependencies so it
 * can run on the server and, served as a static script, in the browser (live
 * preview) - one source of truth.
 *
 * ctx (all plain numbers/booleans, computed server-side per user/year):
 *   nominal_allowance, nominal_personal, carry_over,
 *   taken_total, taken_personal, taken_regular,
 *   not_started                (user starts after the year being evaluated)
 *   accrued, employment_range_adjustment, days_to_end, days_in_period
 */
;(function (root, factory) {
  if (typeof module === 'object' && module.exports) module.exports = factory()
  else root.BulkAdjustBalances = factory()
})(typeof self !== 'undefined' ? self : this, function () {
  function round2(n) {
    return Math.round((Number(n) + Number.EPSILON) * 100) / 100
  }

  function accruedAdjustment(ctx, manual) {
    if (!(ctx.days_in_period > 0)) return 0
    const allowance = ctx.nominal_allowance + manual + (ctx.employment_range_adjustment || 0)
    const delta = (allowance * ctx.days_to_end) / ctx.days_in_period
    return -1 * (Math.round(delta * 2) / 2).toFixed(1)
  }

  function computeBalances(ctx, manual, personal) {
    const accrued = !!ctx.accrued
    const total =
      ctx.nominal_allowance +
      ctx.carry_over +
      manual +
      (accrued ? ctx.employment_range_adjustment || 0 : 0)
    const personalLimit = ctx.nominal_personal + personal
    const available = ctx.not_started
      ? 0
      : total - ctx.taken_total + (accrued ? accruedAdjustment(ctx, manual) : 0)
    const personalRemaining = Math.max(0, personalLimit - ctx.taken_personal)
    const regularLimit = ctx.not_started ? 0 : total - personalLimit
    return {
      total_allowance: round2(total),
      personal_limit: round2(personalLimit),
      regular_limit: round2(regularLimit),
      taken_total: round2(ctx.taken_total),
      taken_personal: round2(ctx.taken_personal),
      taken_regular: round2(ctx.taken_regular),
      available: round2(available),
      vacation_remaining: round2(available - personalRemaining),
      personal_remaining: round2(personalRemaining),
      regular_remaining: round2(Math.max(0, regularLimit - ctx.taken_regular))
    }
  }

  return { computeBalances }
})
