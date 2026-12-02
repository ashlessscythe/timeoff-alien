import { describe, expect, it } from 'vitest'
import { createRequire } from 'module'

const require = createRequire(import.meta.url)
const service = require('../../lib/model/bulkAdjust/service.js')
const { selectScheduleRow } = require('../../lib/model/sessionUser.js')

const MON_FRI = { id: 17, monday: 1, tuesday: 1, wednesday: 1, thursday: 1, friday: 1, saturday: 2, sunday: 2, user_id: null, company_id: 1 }
const MON_WED_SUN = { id: 24, monday: 1, tuesday: 2, wednesday: 1, thursday: 2, friday: 2, saturday: 2, sunday: 1, user_id: 268, company_id: 1 }
const OTHER = { ...MON_FRI, id: 18, user_id: 254 }

const leaveType = { use_allowance: true, use_personal: false }
// Sat 2026-10-24 (morning start) .. Wed 2026-10-28, approved. App model: 3 working days
// (26,27,28) minus 0.5 because the start day part is not "all day" even though it is a Saturday.
const leave = {
  id: 1, user_id: 7, status: 2,
  date_start: new Date('2026-10-24T00:00:00Z'), date_end: new Date('2026-10-28T00:00:00Z'),
  day_part_start: 2, day_part_end: 1, time_start: null, time_end: null,
  leave_types: leaveType, leave_type_id: 1
}

function fakeDb(schedules, theLeave = leave) {
  return {
    users: {
      findMany: async () => [{
        id: 7, name: 'A', lastname: 'B', email: 'a@b.c', admin: false, manager: false, department_id: 1,
        start_date: new Date('2020-01-01T00:00:00Z'), end_date: null,
        departments: { id: 1, name: 'D', allowance: 20, personal: 3, include_public_holidays: false, is_accrued_allowance: false }
      }]
    },
    user_allowance_adjustment: { findMany: async () => [] },
    leaves: { findMany: async () => [theLeave] },
    companies: { findUnique: async () => ({ id: 1, name: 'C', bank_holidays: [] }) },
    schedules: { findMany: async () => schedules }
  }
}

describe('selectScheduleRow', () => {
  it('uses own row, else company default, never another employee row', () => {
    expect(selectScheduleRow([], 7)).toBeNull()
    expect(selectScheduleRow([MON_FRI, OTHER], 7).id).toBe(17) // other's row ignored
    expect(selectScheduleRow([MON_FRI, OTHER], 254).id).toBe(18) // own row wins
    expect(selectScheduleRow([OTHER, MON_WED_SUN], 7)).toBeNull() // no default: built-in Mon-Fri
    expect(selectScheduleRow([MON_FRI, OTHER, MON_WED_SUN], 7).id).toBe(17)
  })
})

describe('loadUsers balances match the employee details page model', () => {
  it('counts taken days like the app: half-part on a non-working edge day, schedule via selectScheduleRow', async () => {
    const [u] = await service.loadUsers(fakeDb([MON_FRI]), 1, 2026, { ids: [7] })
    expect(u.balance_ctx.taken_total).toBe(2.5) // not 3 (per-day calculator of /users list)
    expect(u.balances.vacation_remaining).toBe(20 - 2.5 - 3)
  })

  it('ignores other employees schedules and uses own row when present', async () => {
    // all-day Mon 26 .. Fri 30 Oct: 5 days on Mon-Fri, 2 on Mon/Wed/Sun
    const week = { ...leave, date_start: new Date('2026-10-26T00:00:00Z'), date_end: new Date('2026-10-30T00:00:00Z'), day_part_start: 1, day_part_end: 1 }
    const [a] = await service.loadUsers(fakeDb([MON_FRI, OTHER, MON_WED_SUN], week), 1, 2026, { ids: [7] })
    expect(a.balance_ctx.taken_total).toBe(5)
    const own = { ...MON_WED_SUN, user_id: 7 }
    const [b] = await service.loadUsers(fakeDb([MON_FRI, own], week), 1, 2026, { ids: [7] })
    expect(b.balance_ctx.taken_total).toBe(2)
  })
})
