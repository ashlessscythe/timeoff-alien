'use strict'

/*
 * DB layer (Prisma only) for the interactive Bulk PTO Adjustment tool.
 *
 * Balance mechanism: rows of `user_allowance_adjustment` (one per user+year).
 *   adjustment          -> manual change to the yearly allowance pool
 *   personal_adjustment -> manual change to personal days (moves days between
 *                          the personal and regular parts of the same pool)
 * `adjustment` and carry-over fall back to the latest earlier-year row when the
 * requested year has none; `personal_adjustment` does not.
 */

const moment = require('moment')
const prisma = require('../../prisma/client')
const leaveConstants = require('../leave_constants')
const {
  wrapUser,
  wrapLeave,
  wrapCompany,
  wrapSchedule,
  selectScheduleRow,
  yearOverlapWhere
} = require('../sessionUser')
const UserAllowance = require('../user_allowance')
const { computeBalances } = require('./balances')
const {
  FIELDS,
  sameValue,
  computePreview,
  previewToken
} = require('./compute')

class BulkAdjustError extends Error {
  constructor(code, message, status = 400) {
    super(message)
    this.code = code
    this.status = status
  }
}

const isActive = u => !u.end_date || moment(u.end_date).isAfter(moment())
const fullName = u => `${u.name} ${u.lastname}`.trim()

/**
 * Load users of a company with their effective balances for `year`.
 * filters: { ids, department_id, role, status, q }
 */
async function loadUsers(db, companyId, year, filters = {}) {
  const where = { company_id: companyId }
  if (Array.isArray(filters.ids)) where.id = { in: filters.ids }
  if (filters.department_id) where.department_id = Number(filters.department_id)
  if (filters.role === 'admin') where.admin = true
  else if (filters.role === 'manager') Object.assign(where, { manager: true, admin: false })
  else if (filters.role === 'employee') Object.assign(where, { manager: false, admin: false })
  const q = (filters.q || '').trim()
  if (q) {
    where.OR = q
      .split(/\s+/)
      .slice(0, 4)
      .flatMap(term => [
        { name: { contains: term, mode: 'insensitive' } },
        { lastname: { contains: term, mode: 'insensitive' } },
        { email: { contains: term, mode: 'insensitive' } }
      ])
  }

  let users = await db.users.findMany({
    where,
    include: { departments: true },
    orderBy: [{ lastname: 'asc' }, { name: 'asc' }]
  })
  if (filters.status === 'active') users = users.filter(isActive)
  else if (filters.status === 'inactive') users = users.filter(u => !isActive(u))

  const adjRows = users.length
    ? await db.user_allowance_adjustment.findMany({
        where: { user_id: { in: users.map(u => u.id) }, year: { lte: year } },
        orderBy: { year: 'desc' }
      })
    : []
  const byUser = new Map()
  adjRows.forEach(r => {
    if (!byUser.has(r.user_id)) byUser.set(r.user_id, [])
    byUser.get(r.user_id).push(r)
  })

  // Batched data (no per-user queries). Taken days are computed with the same
  // model code the employee details page uses (sessionUser wrappers), fed with
  // preloaded data, so results match that page exactly - including its
  // schedule selection (selectScheduleRow) and half-day rules.
  const [leaves, companyRow, scheduleRows] = users.length
    ? await Promise.all([
        db.leaves.findMany({
          where: {
            user_id: { in: users.map(u => u.id) },
            status: {
              in: [
                leaveConstants.status_approved(),
                leaveConstants.status_new(),
                leaveConstants.status_pended_revoke()
              ]
            },
            AND: [yearOverlapWhere(moment.utc(String(year), 'YYYY'))]
          },
          include: { leave_types: true }
        }),
        db.companies.findUnique({
          where: { id: companyId },
          include: { bank_holidays: { orderBy: { date: 'asc' } } }
        }),
        // user-specific rows for these users plus the company default row
        db.schedules.findMany({
          where: {
            OR: [
              { user_id: { in: users.map(u => u.id) } },
              { company_id: companyId, user_id: null }
            ]
          }
        })
      ])
    : [[], null, []]
  const company = companyRow ? wrapCompany(companyRow, prisma) : null
  const leavesByUser = new Map()
  leaves.forEach(l => {
    if (!leavesByUser.has(l.user_id)) leavesByUser.set(l.user_id, [])
    leavesByUser.get(l.user_id).push(l)
  })
  const now =
    year === moment.utc().year() ? moment.utc() : moment.utc(String(year), 'YYYY').startOf('year')

  return users.map(u => {
    const rows = byUser.get(u.id) || []
    const exact = rows.find(r => r.year === year) || null
    const startYear = u.start_date ? moment.utc(u.start_date).year() : year
    const fallback = exact || rows.find(r => r.year < year && r.year >= startYear) || null
    const nominalAllowance = u.departments ? u.departments.allowance || 0 : 0
    const nominalPersonal = u.departments ? u.departments.personal || 0 : 0
    const carry = fallback ? fallback.carried_over_allowance || 0 : 0
    const wu = wrapUser({ ...u, companies: null }, prisma)
    wu.company = company
    wu.cached_schedule = wrapSchedule(selectScheduleRow(scheduleRows, u.id), prisma)
    wu.my_leaves = (leavesByUser.get(u.id) || []).map(l => {
      const wl = wrapLeave(l, prisma)
      wl.user = wu
      return wl
    })
    const takenArgs = { year: String(year), include_pending: true }
    const taken = extra => wu.calculate_number_of_days_taken_from_allowance({ ...takenArgs, ...extra })
    const probe = new UserAllowance({
      user: { start_date: u.start_date, end_date: u.end_date, department: u.departments || {} },
      number_of_days_taken_from_allowance: 0,
      number_of_days_taken_personal: 0,
      number_of_days_taken_regular: 0,
      manual_adjustment: 0,
      personal_adjustment: 0,
      carry_over: carry,
      nominal_allowance: nominalAllowance,
      nominal_personal: nominalPersonal,
      now: now.clone()
    })
    const period = probe.accrual_period
    const balanceCtx = {
      nominal_allowance: nominalAllowance,
      nominal_personal: nominalPersonal,
      carry_over: carry,
      taken_total: taken({}),
      taken_personal: taken({ count_personal: true }),
      taken_regular: taken({ count_regular: true }),
      not_started: !!u.start_date && moment.utc(u.start_date).year() > now.year(),
      accrued: probe.is_accrued_allowance,
      employment_range_adjustment: probe.employement_range_adjustment,
      days_to_end: period.days_to_end,
      days_in_period: period.days_in_period
    }
    const curAdj = fallback ? fallback.adjustment || 0 : 0
    const curPers = exact ? exact.personal_adjustment || 0 : 0

    return {
      balance_ctx: balanceCtx,
      balances: computeBalances(balanceCtx, curAdj, curPers),
      id: u.id,
      name: fullName(u),
      email: u.email,
      department_id: u.department_id,
      department: u.departments ? u.departments.name : '',
      role: u.admin ? 'admin' : u.manager ? 'manager' : 'employee',
      active: isActive(u),
      nominal_allowance: nominalAllowance,
      nominal_personal: nominalPersonal,
      carry_over: carry,
      row_existed: !!exact,
      fallback_adjustment: fallback ? fallback.adjustment || 0 : 0,
      current: {
        adjustment: fallback ? fallback.adjustment || 0 : 0,
        personal_adjustment: exact ? exact.personal_adjustment || 0 : 0
      }
    }
  })
}

async function buildPreview(db, { companyId, year, userIds, adjusters }) {
  const users = await loadUsers(db, companyId, year, { ids: userIds })
  const { rows, summary } = computePreview(users, adjusters)
  const token = previewToken({ companyId, year, adjusters, rows })
  return { users, rows, summary, token }
}

function auditRows({ companyId, adminId, year, item, prefix }) {
  return {
    entity_type: 'user',
    entity_id: item.user_id,
    attribute: `${prefix}:${item.field}:${year}`,
    old_value: String(item.old),
    new_value: String(item.new),
    company_id: companyId,
    by_user_id: adminId,
    at: new Date()
  }
}

async function apply({ companyId, adminId, year, userIds, adjusters, reason, token, acknowledge }) {
  try {
    return await prisma.$transaction(
      async tx => {
        const preview = await buildPreview(tx, { companyId, year, userIds, adjusters })
        if (token !== preview.token) {
          throw new BulkAdjustError(
            'stale_preview',
            'Balances changed since you previewed. Nothing was applied - please preview again.',
            409
          )
        }
        const changed = preview.rows.filter(r => r.changed)
        if (!changed.length) {
          throw new BulkAdjustError('nothing_to_change', 'No employees would change, so there is nothing to apply.')
        }
        if (preview.summary.risky > 0 && !acknowledge) {
          throw new BulkAdjustError('ack_required', 'Please tick the confirmation box to acknowledge the highlighted items.')
        }

        const userById = new Map(preview.users.map(u => [u.id, u]))
        const batch = await tx.bulk_adjustment_batches.create({
          data: {
            company_id: companyId,
            admin_user_id: adminId,
            reason: reason || null,
            year,
            params: { adjusters, summary: preview.summary },
            status: 'applied'
          }
        })

        const audits = []
        for (const row of changed) {
          const u = userById.get(row.user_id)
          const data = {}
          FIELDS.forEach(f => {
            if (row.fields[f].changed) data[f] = row.fields[f].after
          })
          await tx.user_allowance_adjustment.upsert({
            where: { user_id_year: { user_id: row.user_id, year } },
            update: data,
            create: {
              user_id: row.user_id,
              year,
              // preserve what the user effectively had through year fall-back
              adjustment: u.fallback_adjustment,
              personal_adjustment: 0,
              carried_over_allowance: u.carry_over,
              created_at: new Date(),
              ...data
            }
          })
          for (const f of FIELDS) {
            if (!row.fields[f].changed) continue
            const item = { user_id: row.user_id, field: f, old: row.fields[f].before, new: row.fields[f].after }
            await tx.bulk_adjustment_items.create({
              data: {
                batch_id: batch.id,
                user_id: row.user_id,
                field: f,
                before: item.old,
                after: item.new,
                row_existed: u.row_existed
              }
            })
            audits.push(auditRows({ companyId, adminId, year, item, prefix: `bulk_adjust#${batch.id}` }))
          }
        }
        audits.push({
          entity_type: 'bulk_adjustment_batch',
          entity_id: batch.id,
          attribute: 'applied',
          old_value: null,
          new_value: `${changed.length} employees, year ${year}${reason ? ': ' + reason.slice(0, 120) : ''}`,
          company_id: companyId,
          by_user_id: adminId,
          at: new Date()
        })
        await tx.audit.createMany({ data: audits })
        return { batch_id: batch.id, applied: changed.length, summary: preview.summary }
      },
      { isolationLevel: 'Serializable', timeout: 60000, maxWait: 10000 }
    )
  } catch (e) {
    if (e && e.code === 'P2034') {
      throw new BulkAdjustError('busy', 'Another change happened at the same time. Nothing was applied - please preview again.', 409)
    }
    throw e
  }
}

async function revert({ companyId, adminId, batchId, force }) {
  return prisma.$transaction(
    async tx => {
      const batch = await tx.bulk_adjustment_batches.findFirst({
        where: { id: batchId, company_id: companyId },
        include: { items: { include: { users: true }, orderBy: { id: 'asc' } } }
      })
      if (!batch) throw new BulkAdjustError('not_found', 'That change could not be found.', 404)
      if (batch.status === 'reverted') {
        throw new BulkAdjustError('already_reverted', 'This change has already been undone.', 409)
      }

      const restored = []
      const skipped = []
      const audits = []
      for (const item of batch.items.filter(i => !i.reverted_at)) {
        const who = fullName(item.users)
        const row = await tx.user_allowance_adjustment.findUnique({
          where: { user_id_year: { user_id: item.user_id, year: batch.year } }
        })
        const current = row ? row[item.field] || 0 : null
        const conflict = current === null || !sameValue(current, item.after)
        if (conflict && !force) {
          skipped.push({
            user_id: item.user_id,
            name: who,
            field: item.field,
            current,
            expected: item.after,
            reason: 'Changed since this adjustment was applied'
          })
          continue
        }
        if (row) {
          await tx.user_allowance_adjustment.update({
            where: { id: row.id },
            data: { [item.field]: item.before }
          })
        } else {
          await tx.user_allowance_adjustment.create({
            data: {
              user_id: item.user_id,
              year: batch.year,
              adjustment: item.field === 'adjustment' ? item.before : 0,
              personal_adjustment: item.field === 'personal_adjustment' ? item.before : 0,
              carried_over_allowance: 0,
              created_at: new Date()
            }
          })
        }
        await tx.bulk_adjustment_items.update({
          where: { id: item.id },
          data: { reverted_at: new Date() }
        })
        restored.push({
          user_id: item.user_id,
          name: who,
          field: item.field,
          from: current,
          to: item.before,
          forced: conflict
        })
        audits.push(
          auditRows({
            companyId,
            adminId,
            year: batch.year,
            item: { user_id: item.user_id, field: item.field, old: current === null ? '' : current, new: item.before },
            prefix: `bulk_adjust_revert#${batch.id}`
          })
        )
      }

      const remaining = await tx.bulk_adjustment_items.count({
        where: { batch_id: batch.id, reverted_at: null }
      })
      const fullyReverted = remaining === 0
      if (fullyReverted) {
        await tx.bulk_adjustment_batches.update({
          where: { id: batch.id },
          data: { status: 'reverted', reverted_at: new Date(), reverted_by_user_id: adminId }
        })
      }
      audits.push({
        entity_type: 'bulk_adjustment_batch',
        entity_id: batch.id,
        attribute: fullyReverted ? 'reverted' : 'revert_partial',
        old_value: null,
        new_value: `restored ${restored.length}, skipped ${skipped.length}${force ? ' (forced)' : ''}`,
        company_id: companyId,
        by_user_id: adminId,
        at: new Date()
      })
      await tx.audit.createMany({ data: audits })
      return { batch_id: batch.id, fully_reverted: fullyReverted, restored, skipped }
    },
    { isolationLevel: 'Serializable', timeout: 60000, maxWait: 10000 }
  )
}

async function listBatches(companyId, limit = 25) {
  const batches = await prisma.bulk_adjustment_batches.findMany({
    where: { company_id: companyId },
    orderBy: { created_at: 'desc' },
    take: limit,
    include: {
      admin: { select: { name: true, lastname: true } },
      reverted_by: { select: { name: true, lastname: true } },
      items: { include: { users: { select: { name: true, lastname: true } } }, orderBy: { id: 'asc' } }
    }
  })
  return batches.map(b => ({
    id: b.id,
    year: b.year,
    reason: b.reason,
    status: b.status,
    created_at: b.created_at,
    reverted_at: b.reverted_at,
    admin: b.admin ? fullName(b.admin) : 'Unknown',
    reverted_by: b.reverted_by ? fullName(b.reverted_by) : null,
    params: b.params,
    employee_count: new Set(b.items.map(i => i.user_id)).size,
    pending_items: b.items.filter(i => !i.reverted_at).length,
    items: b.items.map(i => ({
      user_id: i.user_id,
      name: fullName(i.users),
      field: i.field,
      before: i.before,
      after: i.after,
      reverted: !!i.reverted_at
    }))
  }))
}

module.exports = {
  BulkAdjustError,
  loadUsers,
  buildPreview,
  apply,
  revert,
  listBatches
}
