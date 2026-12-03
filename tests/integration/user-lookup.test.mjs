import { beforeAll, describe, expect, it } from 'vitest'
import app from '../support/loadEnvAndApp.mjs'
import {
  createAgent,
  registerCompanyAndAdmin,
  addEmployee,
  loginAsNewAgent,
  TEST_PASSWORD
} from '../support/http.mjs'
import { createRequire } from 'module'

const require = createRequire(import.meta.url)
const prisma = require('../../lib/prisma/client.js')

describe('admin user lookup', () => {
  let agent
  let empAgent
  const tag = `zq${Date.now()}`

  beforeAll(async () => {
    agent = createAgent(app)
    const { email } = await registerCompanyAndAdmin(agent)
    const admin = await prisma.users.findFirst({ where: { email } })
    const e = `${tag}_emp@example.com`
    await addEmployee(agent, { email: e, departmentId: admin.department_id, name: `${tag}Ann`, lastname: 'Lookup' })
    ;({ agent: empAgent } = await loginAsNewAgent(app, e, TEST_PASSWORD))
  })

  it('returns matching company users to admins', async () => {
    const res = await agent.get('/api/v1/user-lookup').query({ q: `${tag}ann look` })
    expect(res.status).toBe(200)
    expect(res.body.users).toHaveLength(1)
    expect(res.body.users[0]).toMatchObject({ lastname: 'Lookup', role: 'Employee', inactive: false })
  })

  it('lists users with an empty query', async () => {
    const res = await agent.get('/api/v1/user-lookup')
    expect(res.status).toBe(200)
    expect(res.body.users.length).toBeGreaterThanOrEqual(2)
  })

  it('forbids non-admins and does not render the modal for them', async () => {
    expect((await empAgent.get('/api/v1/user-lookup')).status).toBe(403)
    const page = await empAgent.get('/calendar/')
    expect(page.text).not.toContain('user_lookup_modal')
    const adminPage = await agent.get('/calendar/')
    expect(adminPage.text).toContain('user_lookup_modal')
  })
})
