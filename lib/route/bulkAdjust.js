'use strict'

/*
 * Interactive Bulk PTO Adjustment (admin only).
 * Page: GET /settings/bulk-adjust/ ; JSON endpoints under the same prefix.
 */

const path = require('path')
const express = require('express')
const moment = require('moment')
const prisma = require('../prisma/client')
const ensureAdmin = require('../middleware/ensure_user_is_admin')
const { validateAdjusters, describeAdjusters } = require('../model/bulkAdjust/compute')
const service = require('../model/bulkAdjust/service')

const router = express.Router()
const BASE = '/bulk-adjust'
const MAX_USERS = 2000

router.use(BASE, ensureAdmin)

function parseYear(raw) {
  const current = moment.utc().year()
  const y = raw === undefined || raw === '' ? current : Number(raw)
  if (!Number.isInteger(y) || y < current - 1 || y > current + 1) return null
  return y
}

function parseIds(raw) {
  if (!Array.isArray(raw)) return null
  const ids = [...new Set(raw.map(Number))]
  if (!ids.length || ids.length > MAX_USERS || ids.some(n => !Number.isInteger(n) || n <= 0)) {
    return null
  }
  return ids
}

function fail(res, status, error, extra) {
  return res.status(status).json(Object.assign({ ok: false, error }, extra))
}

function handle(fn) {
  return async (req, res) => {
    try {
      await fn(req, res)
    } catch (e) {
      if (e instanceof service.BulkAdjustError) return fail(res, e.status, e.message, { code: e.code })
      console.error('Bulk adjust error:', e)
      return fail(res, 500, 'Something went wrong. Nothing was changed.')
    }
  }
}

router.get(`${BASE}/`, handle(async (req, res) => {
  const company = await req.user.getCompany()
  const departments = await prisma.departments.findMany({
    where: { company_id: company.id },
    orderBy: { name: 'asc' },
    select: { id: true, name: true }
  })
  const year = moment.utc().year()
  res.render('settings_bulk_adjust', {
    company,
    title: 'Bulk PTO Adjustment | TimeOff',
    departments,
    year,
    years: [year - 1, year, year + 1].map(y => ({ value: y, selected: y === year }))
  })
}))

// Same balance calculator as the server, shared with the browser for live preview.
router.get(`${BASE}/balances.js`, (req, res) => {
  res.type('application/javascript')
  res.sendFile(path.join(__dirname, '../model/bulkAdjust/balances.js'))
})

router.get(`${BASE}/users/`, handle(async (req, res) => {
  const year = parseYear(req.query.year)
  if (!year) return fail(res, 400, 'Please choose a valid year.')
  const users = await service.loadUsers(prisma, req.user.company_id, year, {
    department_id: req.query.department_id,
    role: req.query.role,
    status: req.query.status || 'active',
    q: req.query.q
  })
  res.json({ ok: true, year, users })
}))

function parseRequest(req, res) {
  const year = parseYear(req.body.year)
  if (!year) return fail(res, 400, 'Please choose a valid year.')
  const ids = parseIds(req.body.user_ids)
  if (!ids) return fail(res, 400, `Select between 1 and ${MAX_USERS} employees.`)
  const v = validateAdjusters(req.body.adjusters)
  if (!v.ok) return fail(res, 400, 'Please fix the highlighted fields.', { fieldErrors: v.errors })
  const reason = typeof req.body.reason === 'string' ? req.body.reason.trim().slice(0, 500) : ''
  return { year, ids, adjusters: v.adjusters, reason }
}

router.post(`${BASE}/preview/`, handle(async (req, res) => {
  const p = parseRequest(req, res)
  if (!p.year) return
  // Dry run: read-only, never writes.
  const preview = await service.buildPreview(prisma, {
    companyId: req.user.company_id,
    year: p.year,
    userIds: p.ids,
    adjusters: p.adjusters
  })
  res.json({
    ok: true,
    year: p.year,
    description: describeAdjusters(p.adjusters),
    summary: preview.summary,
    token: preview.token,
    rows: preview.rows
  })
}))

router.post(`${BASE}/apply/`, handle(async (req, res) => {
  const p = parseRequest(req, res)
  if (!p.year) return
  if (typeof req.body.token !== 'string' || !req.body.token) {
    return fail(res, 400, 'Please run a preview first.')
  }
  const result = await service.apply({
    companyId: req.user.company_id,
    adminId: req.user.id,
    year: p.year,
    userIds: p.ids,
    adjusters: p.adjusters,
    reason: p.reason,
    token: req.body.token,
    acknowledge: req.body.acknowledge === true
  })
  res.json({ ok: true, description: describeAdjusters(p.adjusters), ...result })
}))

router.get(`${BASE}/batches/`, handle(async (req, res) => {
  res.json({ ok: true, batches: await service.listBatches(req.user.company_id) })
}))

router.post(`${BASE}/batches/:id/revert/`, handle(async (req, res) => {
  const batchId = Number(req.params.id)
  if (!Number.isInteger(batchId) || batchId <= 0) return fail(res, 404, 'That change could not be found.')
  const result = await service.revert({
    companyId: req.user.company_id,
    adminId: req.user.id,
    batchId,
    force: req.body.force === true
  })
  res.json({ ok: true, ...result })
}))

module.exports = router
