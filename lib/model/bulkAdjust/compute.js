'use strict'

/*
 * Pure (no DB) computation for the interactive Bulk PTO Adjustment tool.
 *
 * Two stored fields on `user_allowance_adjustment` (per user, per year) are
 * adjustable:
 *   - adjustment          : manual change to the yearly allowance pool
 *   - personal_adjustment : manual change to the personal-days allowance
 */

const crypto = require('crypto')
const { computeBalances } = require('./balances')

const FIELDS = ['adjustment', 'personal_adjustment']
const MODES = ['delta', 'set']
const MIN_VALUE = -100
const MAX_VALUE = 100
const LARGE_CHANGE_DAYS = 10
const EPSILON = 1e-9

function round2(n) {
  return Math.round((Number(n) + Number.EPSILON) * 100) / 100
}

function sameValue(a, b) {
  return Math.abs(Number(a) - Number(b)) < EPSILON
}

function parseNumber(raw) {
  if (typeof raw === 'number') return Number.isFinite(raw) ? raw : NaN
  if (typeof raw !== 'string') return NaN
  const s = raw.trim()
  if (!/^[-+]?\d+(\.\d+)?$/.test(s)) return NaN
  return Number(s)
}

/**
 * Validate admin input. Returns { ok, adjusters, errors } where errors is
 * { [field]: message } (plus `_form` for form-level problems).
 * Input shape: { adjustment: {mode, value}|null, personal_adjustment: {...}|null }
 * A field that is missing/empty/disabled is simply not adjusted.
 */
function validateAdjusters(input) {
  const errors = {}
  const adjusters = {}
  const src = input && typeof input === 'object' ? input : {}

  FIELDS.forEach(field => {
    const a = src[field]
    if (!a || typeof a !== 'object' || a.enabled === false) return
    if (a.value === '' || a.value === undefined || a.value === null) return

    if (!MODES.includes(a.mode)) {
      errors[field] = 'Please choose "Add / subtract" or "Set to".'
      return
    }
    const value = parseNumber(a.value)
    if (Number.isNaN(value)) {
      errors[field] = 'Please enter a number, for example 2 or 0.5.'
      return
    }
    if (value < MIN_VALUE || value > MAX_VALUE) {
      errors[field] = `Please enter a value between ${MIN_VALUE} and ${MAX_VALUE}.`
      return
    }
    if (Math.abs(round2(value) - value) > EPSILON) {
      errors[field] = 'Please use at most 2 decimal places.'
      return
    }
    adjusters[field] = { mode: a.mode, value: round2(value) }
  })

  if (!Object.keys(adjusters).length && !Object.keys(errors).length) {
    errors._form = 'Enter a change for vacation days, personal days, or both.'
  }
  return { ok: Object.keys(errors).length === 0, adjusters, errors }
}

function computeNewValue(current, adjuster) {
  if (!adjuster) return round2(current)
  return adjuster.mode === 'set'
    ? round2(adjuster.value)
    : round2(Number(current) + adjuster.value)
}

/**
 * Compute before/after rows for users.
 * user: { id, name, current: {adjustment, personal_adjustment},
 *         nominal_allowance, nominal_personal, carry_over }
 * Returns { rows, summary }.
 */
function computePreview(users, adjusters) {
  const rows = users.map(u => {
    const fields = {}
    const warnings = []
    let changed = false
    let large = false

    FIELDS.forEach(f => {
      const before = round2(u.current[f] || 0)
      const after = adjusters[f] ? computeNewValue(before, adjusters[f]) : before
      const isChanged = !!adjusters[f] && !sameValue(before, after)
      if (isChanged) changed = true
      if (isChanged && Math.abs(after - before) > LARGE_CHANGE_DAYS) large = true
      fields[f] = { before, after, changed: isChanged }
    })

    const ctx = u.balance_ctx || {
      nominal_allowance: u.nominal_allowance || 0,
      nominal_personal: u.nominal_personal || 0,
      carry_over: u.carry_over || 0,
      taken_total: 0,
      taken_personal: 0,
      taken_regular: 0
    }
    const balances = {
      before: computeBalances(ctx, fields.adjustment.before, fields.personal_adjustment.before),
      after: computeBalances(ctx, fields.adjustment.after, fields.personal_adjustment.after)
    }
    const pool = balances.after.total_allowance
    const personalLimit = balances.after.personal_limit
    const regular = round2(pool - personalLimit)

    if (changed) {
      if (pool < 0) {
        warnings.push({ code: 'negative_pool', level: 'risk', message: 'Total yearly allowance would be below zero.' })
      }
      if (personalLimit < 0) {
        warnings.push({ code: 'negative_personal', level: 'risk', message: 'Personal days allowance would be below zero.' })
      }
      if (pool >= 0 && personalLimit >= 0 && regular < 0) {
        warnings.push({ code: 'negative_regular', level: 'risk', message: 'Regular vacation days (total minus personal) would be below zero.' })
      }
      if (balances.after.vacation_remaining < 0 && balances.after.vacation_remaining < balances.before.vacation_remaining) {
        warnings.push({ code: 'negative_remaining', level: 'risk', message: 'Remaining vacation days would be below zero (more already booked than allowed).' })
      }
      if (large) {
        warnings.push({ code: 'large_change', level: 'risk', message: `A change of more than ${LARGE_CHANGE_DAYS} days.` })
      }
    } else {
      warnings.push({ code: 'unchanged', level: 'info', message: 'No change for this employee.' })
    }

    return {
      user_id: u.id,
      name: u.name,
      changed,
      fields,
      balances,
      resulting: { pool, personal_limit: personalLimit, regular },
      warnings
    }
  })

  const summary = {
    selected: rows.length,
    changed: rows.filter(r => r.changed).length,
    unchanged: rows.filter(r => !r.changed).length,
    risky: rows.filter(r => r.warnings.some(w => w.level === 'risk')).length,
    negative: rows.filter(r =>
      r.warnings.some(w => /^negative_/.test(w.code))
    ).length,
    large: rows.filter(r => r.warnings.some(w => w.code === 'large_change')).length
  }
  return { rows, summary }
}

/**
 * Fingerprint of exactly what was previewed (adjusters, year, per-user before
 * and after values). Apply recomputes and compares so the admin only ever
 * applies what they saw.
 */
function previewToken({ companyId, year, adjusters, rows }) {
  const payload = JSON.stringify({
    c: companyId,
    y: year,
    a: FIELDS.map(f => (adjusters[f] ? [f, adjusters[f].mode, adjusters[f].value] : null)),
    r: rows
      .filter(r => r.changed)
      .map(r => [
        r.user_id,
        r.fields.adjustment.before,
        r.fields.adjustment.after,
        r.fields.personal_adjustment.before,
        r.fields.personal_adjustment.after
      ])
      .sort((x, y) => x[0] - y[0])
  })
  return crypto.createHash('sha256').update(payload).digest('hex')
}

/** Plain-language one-liner, e.g. "2 employees: vacation +2, personal set to 3." */
function describeAdjusters(adjusters) {
  const label = { adjustment: 'vacation', personal_adjustment: 'personal' }
  return FIELDS.filter(f => adjusters[f])
    .map(f => {
      const a = adjusters[f]
      if (a.mode === 'set') return `${label[f]} set to ${a.value}`
      return `${label[f]} ${a.value >= 0 ? '+' : '-'}${Math.abs(a.value)}`
    })
    .join(', ')
}

module.exports = {
  FIELDS,
  MIN_VALUE,
  MAX_VALUE,
  LARGE_CHANGE_DAYS,
  round2,
  sameValue,
  validateAdjusters,
  computeNewValue,
  computePreview,
  previewToken,
  describeAdjusters
}
