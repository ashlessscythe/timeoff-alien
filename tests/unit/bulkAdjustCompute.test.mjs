import { describe, expect, it } from 'vitest'
import { createRequire } from 'module'

const require = createRequire(import.meta.url)
const {
  validateAdjusters,
  computeNewValue,
  computePreview,
  previewToken,
  describeAdjusters
} = require('../../lib/model/bulkAdjust/compute.js')

const user = (id, adj, pers, extra = {}) => ({
  id,
  name: `U${id}`,
  current: { adjustment: adj, personal_adjustment: pers },
  nominal_allowance: 20,
  nominal_personal: 3,
  carry_over: 0,
  ...extra
})

describe('validateAdjusters', () => {
  it('accepts decimals and both modes', () => {
    const v = validateAdjusters({
      adjustment: { mode: 'delta', value: '0.5' },
      personal_adjustment: { mode: 'set', value: '-2' }
    })
    expect(v.ok).toBe(true)
    expect(v.adjusters.adjustment).toEqual({ mode: 'delta', value: 0.5 })
    expect(v.adjusters.personal_adjustment).toEqual({ mode: 'set', value: -2 })
  })

  it('rejects empty form, junk, out of range, bad mode, >2 decimals', () => {
    expect(validateAdjusters({}).errors._form).toBeTruthy()
    expect(validateAdjusters({ adjustment: { mode: 'delta', value: 'abc' } }).errors.adjustment).toBeTruthy()
    expect(validateAdjusters({ adjustment: { mode: 'delta', value: '101' } }).errors.adjustment).toBeTruthy()
    expect(validateAdjusters({ adjustment: { mode: 'delta', value: '-100.5' } }).errors.adjustment).toBeTruthy()
    expect(validateAdjusters({ adjustment: { mode: 'x', value: '1' } }).errors.adjustment).toBeTruthy()
    expect(validateAdjusters({ adjustment: { mode: 'delta', value: '1.234' } }).errors.adjustment).toBeTruthy()
    expect(validateAdjusters({ adjustment: { mode: 'delta', value: 'NaN' } }).ok).toBe(false)
  })

  it('ignores empty fields', () => {
    const v = validateAdjusters({
      adjustment: { mode: 'delta', value: '' },
      personal_adjustment: { mode: 'delta', value: '1' }
    })
    expect(v.ok).toBe(true)
    expect(Object.keys(v.adjusters)).toEqual(['personal_adjustment'])
  })
})

describe('computeNewValue', () => {
  it('adds, subtracts and sets without float noise', () => {
    expect(computeNewValue(0.1, { mode: 'delta', value: 0.2 })).toBe(0.3)
    expect(computeNewValue(2, { mode: 'delta', value: -0.5 })).toBe(1.5)
    expect(computeNewValue(7, { mode: 'set', value: 1.25 })).toBe(1.25)
    expect(computeNewValue(7, null)).toBe(7)
  })
})

describe('computePreview', () => {
  it('computes before/after and marks unchanged users', () => {
    const adj = { adjustment: { mode: 'set', value: 2 } }
    const { rows, summary } = computePreview([user(1, 0, 0), user(2, 2, 0)], adj)
    expect(rows[0].fields.adjustment).toEqual({ before: 0, after: 2, changed: true })
    expect(rows[0].fields.personal_adjustment.changed).toBe(false)
    expect(rows[1].changed).toBe(false)
    expect(rows[1].warnings[0].code).toBe('unchanged')
    expect(summary).toMatchObject({ selected: 2, changed: 1, unchanged: 1, risky: 0 })
  })

  it('warns on negative balances and large changes', () => {
    const adj = { adjustment: { mode: 'delta', value: -25 } }
    const { rows, summary } = computePreview([user(1, 0, 0)], adj)
    expect(rows[0].warnings.map(w => w.code)).toEqual(expect.arrayContaining(['negative_pool', 'large_change']))
    expect(summary.risky).toBe(1)
    expect(summary.negative).toBe(1)

    const p = computePreview([user(1, 0, 0)], { personal_adjustment: { mode: 'set', value: -5 } })
    expect(p.rows[0].warnings.map(w => w.code)).toContain('negative_personal')
  })

  it('flags regular days going negative when personal exceeds pool', () => {
    const { rows } = computePreview(
      [user(1, 0, 0, { nominal_allowance: 3, nominal_personal: 3 })],
      { personal_adjustment: { mode: 'delta', value: 2 } }
    )
    expect(rows[0].warnings.map(w => w.code)).toContain('negative_regular')
  })
})

describe('previewToken / describeAdjusters', () => {
  const adj = { adjustment: { mode: 'delta', value: 1 } }
  it('is stable and sensitive to before values', () => {
    const a = computePreview([user(1, 0, 0)], adj).rows
    const b = computePreview([user(1, 0, 0)], adj).rows
    const c = computePreview([user(1, 0.5, 0)], adj).rows
    const t = r => previewToken({ companyId: 1, year: 2026, adjusters: adj, rows: r })
    expect(t(a)).toBe(t(b))
    expect(t(a)).not.toBe(t(c))
  })
  it('describes in plain language', () => {
    expect(
      describeAdjusters({
        adjustment: { mode: 'delta', value: 2 },
        personal_adjustment: { mode: 'set', value: 3 }
      })
    ).toBe('vacation +2, personal set to 3')
  })
})

describe('computeBalances matches UserAllowance', () => {
  const moment = require('moment')
  const UserAllowance = require('../../lib/model/user_allowance.js')
  const { computeBalances } = require('../../lib/model/bulkAdjust/balances.js')

  function build(scn, manual, personal) {
    return new UserAllowance({
      user: {
        start_date: scn.start,
        end_date: scn.end || null,
        department: { is_accrued_allowance: !!scn.accrued }
      },
      number_of_days_taken_from_allowance: scn.taken,
      number_of_days_taken_personal: scn.takenP,
      number_of_days_taken_regular: scn.takenR,
      manual_adjustment: manual,
      personal_adjustment: personal,
      carry_over: scn.carry,
      nominal_allowance: scn.nominal,
      nominal_personal: scn.nominalP,
      now: moment.utc(scn.now)
    })
  }

  function ctxFrom(scn) {
    const probe = build(scn, 0, 0)
    const period = probe.accrual_period
    return {
      nominal_allowance: scn.nominal,
      nominal_personal: scn.nominalP,
      carry_over: scn.carry,
      taken_total: scn.taken,
      taken_personal: scn.takenP,
      taken_regular: scn.takenR,
      not_started: moment.utc(scn.start).year() > moment.utc(scn.now).year(),
      accrued: probe.is_accrued_allowance,
      employment_range_adjustment: probe.employement_range_adjustment,
      days_to_end: period.days_to_end,
      days_in_period: period.days_in_period
    }
  }

  const base = { start: '2020-01-01', nominal: 20, nominalP: 3, carry: 2, taken: 6, takenP: 2, takenR: 4, now: '2026-06-15' }
  const scenarios = [
    base,
    { ...base, accrued: true },
    { ...base, accrued: true, start: '2026-03-10' },
    { ...base, accrued: true, end: '2026-09-30' },
    { ...base, start: '2027-02-01' },
    { ...base, takenP: 5, taken: 9, takenR: 4 },
    { ...base, carry: 0, nominal: 0 }
  ]
  const adjustments = [[0, 0], [2, 1], [-3.5, 0.5], [0.25, -2], [12, 4]]

  it('gives identical balances for every scenario/adjustment', () => {
    for (const scn of scenarios) {
      const ctx = ctxFrom(scn)
      for (const [m, p] of adjustments) {
        const ua = build(scn, m, p)
        const b = computeBalances(ctx, m, p)
        expect(b.total_allowance).toBeCloseTo(ua.total_number_of_days_in_allowance, 6)
        expect(b.available).toBeCloseTo(ua.number_of_days_available_in_allowance, 6)
        expect(b.vacation_remaining).toBeCloseTo(ua.vacation_remaining, 6)
        expect(b.personal_remaining).toBeCloseTo(ua.total_personal_available, 6)
        expect(b.regular_limit).toBeCloseTo(ua.number_of_regular_allowance, 6)
        expect(b.regular_remaining).toBeCloseTo(ua.remaining_regular_allowance, 6)
      }
    }
  })

  it('computePreview uses the same calculator for after-values', () => {
    const ctx = ctxFrom(base)
    const u = { id: 1, name: 'A', current: { adjustment: 1, personal_adjustment: 0 }, balance_ctx: ctx }
    const { rows } = computePreview([u], { adjustment: { mode: 'delta', value: 2 }, personal_adjustment: { mode: 'set', value: 1 } })
    const ua = build(base, 3, 1)
    expect(rows[0].balances.after.vacation_remaining).toBeCloseTo(ua.vacation_remaining, 6)
    expect(rows[0].balances.after.personal_remaining).toBeCloseTo(ua.total_personal_available, 6)
    expect(rows[0].balances.before.vacation_remaining).toBeCloseTo(build(base, 1, 0).vacation_remaining, 6)
  })
})
