import { beforeAll, describe, expect, it } from 'vitest'
import app from '../support/loadEnvAndApp.mjs'
import {
  createAgent,
  registerCompanyAndAdmin,
  addEmployee,
  loginAsNewAgent,
  expectRedirectToHome,
  TEST_PASSWORD
} from '../support/http.mjs'
import { createRequire } from 'module'
import moment from 'moment'

const require = createRequire(import.meta.url)
const prisma = require('../../lib/prisma/client.js')
const { loadSessionUserById } = require('../../lib/model/sessionUser.js')
const service = require('../../lib/model/bulkAdjust/service.js')

const YEAR = new Date().getUTCFullYear()
const BASE = '/settings/bulk-adjust'

describe('bulk PTO adjust', () => {
  let agent
  let empAgent
  let ids = []
  let adminId

  const rowOf = userId =>
    prisma.user_allowance_adjustment.findUnique({
      where: { user_id_year: { user_id: userId, year: YEAR } }
    })

  const body = (extra = {}) => ({
    year: YEAR,
    user_ids: ids,
    adjusters: {
      adjustment: { mode: 'delta', value: '2' },
      personal_adjustment: { mode: 'set', value: '1.5' }
    },
    ...extra
  })

  beforeAll(async () => {
    agent = createAgent(app)
    const { email } = await registerCompanyAndAdmin(agent)
    const admin = await prisma.users.findFirst({ where: { email } })
    adminId = admin.id
    for (const n of ['One', 'Two']) {
      const e = `bulk_${n.toLowerCase()}_${Date.now()}@example.com`
      await addEmployee(agent, { email: e, departmentId: admin.department_id, name: 'Bulk', lastname: n })
      ids.push((await prisma.users.findFirst({ where: { email: e } })).id)
    }
    const e = `bulk_emp_${Date.now()}@example.com`
    await addEmployee(agent, { email: e, departmentId: admin.department_id, name: 'Plain', lastname: 'Emp' })
    ;({ agent: empAgent } = await loginAsNewAgent(app, e, TEST_PASSWORD))
  })

  it('rejects non-admins and anonymous users', async () => {
    expectRedirectToHome(await empAgent.get(`${BASE}/`))
    expectRedirectToHome(await empAgent.post(`${BASE}/apply/`).send(body()))
    expectRedirectToHome(await createAgent(app).get(`${BASE}/`))
  })

  it('validates input', async () => {
    const res = await agent.post(`${BASE}/preview/`).send(body({ adjusters: { adjustment: { mode: 'delta', value: '999' } } }))
    expect(res.status).toBe(400)
    expect(res.body.fieldErrors.adjustment).toBeTruthy()
  })

  it('dry run writes nothing', async () => {
    const res = await agent.post(`${BASE}/preview/`).send(body())
    expect(res.status).toBe(200)
    expect(res.body.summary.changed).toBe(2)
    expect(res.body.rows[0].fields.adjustment.after).toBe(2)
    expect(await rowOf(ids[0])).toBeNull()
    expect(await prisma.bulk_adjustment_batches.count({ where: { admin_user_id: adminId } })).toBe(0)
  })

  it('apply requires a matching preview token', async () => {
    const res = await agent.post(`${BASE}/apply/`).send(body({ token: 'bogus' }))
    expect(res.status).toBe(409)
    expect(await rowOf(ids[0])).toBeNull()
  })

  let batchId
  it('applies exactly what was previewed, with audit and history', async () => {
    const pv = (await agent.post(`${BASE}/preview/`).send(body())).body
    const res = await agent.post(`${BASE}/apply/`).send(body({ token: pv.token }))
    expect(res.status).toBe(200)
    batchId = res.body.batch_id
    for (const id of ids) {
      const r = await rowOf(id)
      expect(r.adjustment).toBe(2)
      expect(r.personal_adjustment).toBe(1.5)
    }
    const items = await prisma.bulk_adjustment_items.findMany({ where: { batch_id: batchId } })
    expect(items).toHaveLength(4)
    const audits = await prisma.audit.count({ where: { entity_type: 'bulk_adjustment_batch', entity_id: batchId } })
    expect(audits).toBe(1)
    const hist = await agent.get(`${BASE}/batches/`)
    expect(hist.body.batches[0]).toMatchObject({ id: batchId, status: 'applied', employee_count: 2 })
  })

  it('preview is stale after balances change', async () => {
    const pv = (await agent.post(`${BASE}/preview/`).send(body({ adjusters: { adjustment: { mode: 'delta', value: '1' } } }))).body
    await prisma.user_allowance_adjustment.update({
      where: { user_id_year: { user_id: ids[0], year: YEAR } },
      data: { adjustment: 9 }
    })
    const res = await agent.post(`${BASE}/apply/`).send(body({ adjusters: { adjustment: { mode: 'delta', value: '1' } }, token: pv.token }))
    expect(res.status).toBe(409)
    expect((await rowOf(ids[0])).adjustment).toBe(9)
    await prisma.user_allowance_adjustment.update({
      where: { user_id_year: { user_id: ids[0], year: YEAR } },
      data: { adjustment: 2 }
    })
  })

  it('revert skips conflicts, reports them, and force overrides', async () => {
    await prisma.user_allowance_adjustment.update({
      where: { user_id_year: { user_id: ids[1], year: YEAR } },
      data: { adjustment: 7 }
    })
    const res = await agent.post(`${BASE}/batches/${batchId}/revert/`).send({})
    expect(res.status).toBe(200)
    expect(res.body.skipped).toHaveLength(1)
    expect(res.body.skipped[0]).toMatchObject({ user_id: ids[1], field: 'adjustment', current: 7, expected: 2 })
    expect(res.body.fully_reverted).toBe(false)
    expect((await rowOf(ids[0])).adjustment).toBe(0)
    expect((await rowOf(ids[1])).adjustment).toBe(7)
    expect((await rowOf(ids[1])).personal_adjustment).toBe(0)

    const forced = await agent.post(`${BASE}/batches/${batchId}/revert/`).send({ force: true })
    expect(forced.body.fully_reverted).toBe(true)
    expect((await rowOf(ids[1])).adjustment).toBe(0)

    const batch = await prisma.bulk_adjustment_batches.findUnique({ where: { id: batchId } })
    expect(batch.status).toBe('reverted')
    expect(batch.reverted_by_user_id).toBe(adminId)
    expect(batch.reverted_at).toBeTruthy()

    const again = await agent.post(`${BASE}/batches/${batchId}/revert/`).send({})
    expect(again.status).toBe(409)
    expect(await prisma.bulk_adjustment_items.count({ where: { batch_id: batchId } })).toBe(4)
  })

  it('shows the same balances as the app calculator, before and after the write', async () => {
    const appBalances = async id => {
      const u = await loadSessionUserById(prisma, id)
      const a = await u.promise_allowance({ year: moment.utc(), include_pending: true })
      return {
        vacation_remaining: a.vacation_remaining,
        personal_remaining: a.total_personal_available,
        total_allowance: a.total_number_of_days_in_allowance
      }
    }
    const adjusters = { adjustment: { mode: 'delta', value: '3' }, personal_adjustment: { mode: 'delta', value: '1' } }
    const [before] = await service.loadUsers(prisma, (await prisma.users.findUnique({ where: { id: ids[0] } })).company_id, YEAR, { ids: [ids[0]] })
    const app0 = await appBalances(ids[0])
    expect(before.balances.vacation_remaining).toBeCloseTo(app0.vacation_remaining, 6)
    expect(before.balances.personal_remaining).toBeCloseTo(app0.personal_remaining, 6)

    const pv = (await agent.post(`${BASE}/preview/`).send(body({ user_ids: [ids[0]], adjusters }))).body
    const predicted = pv.rows[0].balances.after
    const res = await agent.post(`${BASE}/apply/`).send(body({ user_ids: [ids[0]], adjusters, token: pv.token }))
    expect(res.status).toBe(200)
    const app1 = await appBalances(ids[0])
    expect(predicted.vacation_remaining).toBeCloseTo(app1.vacation_remaining, 6)
    expect(predicted.personal_remaining).toBeCloseTo(app1.personal_remaining, 6)
    expect(predicted.total_allowance).toBeCloseTo(app1.total_allowance, 6)
    await agent.post(`${BASE}/batches/${res.body.batch_id}/revert/`).send({})
  })

  it('falls back to the previous year adjustment when the year has no row', async () => {
    const uid = ids[1]
    // fall-back only looks at years >= the employee's start year (as the app does)
    await prisma.users.update({ where: { id: uid }, data: { start_date: new Date('2020-01-01T00:00:00Z') } })
    await prisma.user_allowance_adjustment.deleteMany({ where: { user_id: uid } })
    await prisma.user_allowance_adjustment.create({
      data: { user_id: uid, year: YEAR - 1, adjustment: 4, personal_adjustment: 9, carried_over_allowance: 2, created_at: new Date() }
    })
    const cid = (await prisma.users.findUnique({ where: { id: uid } })).company_id
    const [u] = await service.loadUsers(prisma, cid, YEAR, { ids: [uid] })
    expect(u.current).toEqual({ adjustment: 4, personal_adjustment: 0 }) // personal does not fall back
    expect(u.row_existed).toBe(false)
    expect(u.carry_over).toBe(2)
    const [none] = await service.loadUsers(prisma, cid, YEAR, { ids: [ids[0]] })
    expect(none.balances.total_allowance).toBe(none.balance_ctx.nominal_allowance + none.balance_ctx.carry_over + none.current.adjustment)
    await prisma.user_allowance_adjustment.deleteMany({ where: { user_id: uid } })
  })

  it('requires acknowledgement for risky changes', async () => {
    const adjusters = { adjustment: { mode: 'delta', value: '-60' } }
    const pv = (await agent.post(`${BASE}/preview/`).send(body({ adjusters }))).body
    expect(pv.summary.risky).toBeGreaterThan(0)
    const no = await agent.post(`${BASE}/apply/`).send(body({ adjusters, token: pv.token }))
    expect(no.status).toBe(400)
    expect(no.body.code).toBe('ack_required')
    const yes = await agent.post(`${BASE}/apply/`).send(body({ adjusters, token: pv.token, acknowledge: true }))
    expect(yes.status).toBe(200)
  })
})
