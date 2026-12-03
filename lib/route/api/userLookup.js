'use strict'

const express = require('express')
const router = express.Router()
const prisma = require('../../prisma/client')

const MAX_RESULTS = 50

const ensureAdminJson = (req, res, next) => {
  if (!req.user) {
    return res.status(401).json({ error: 'Unauthorized' })
  }
  if (!req.user.is_admin()) {
    return res.status(403).json({ error: 'Forbidden' })
  }
  next()
}

// Admin-only quick user lookup: GET /api/v1/user-lookup?q=term
router.get('/', ensureAdminJson, async (req, res) => {
  try {
    const q = String(req.query.q || '').trim().slice(0, 100)
    const where = { company_id: req.user.company_id }

    if (q) {
      const parts = q.split(/\s+/).filter(Boolean)
      where.AND = parts.map(part => {
        const c = { contains: part, mode: 'insensitive' }
        return {
          OR: [
            { name: c },
            { lastname: c },
            { email: c },
            { departments: { name: c } }
          ]
        }
      })
    }

    const users = await prisma.users.findMany({
      where,
      take: MAX_RESULTS + 1,
      orderBy: [{ lastname: 'asc' }, { name: 'asc' }],
      select: {
        id: true,
        name: true,
        lastname: true,
        email: true,
        admin: true,
        manager: true,
        activated: true,
        end_date: true,
        departments: { select: { name: true } }
      }
    })

    const now = new Date()
    const truncated = users.length > MAX_RESULTS
    const items = users.slice(0, MAX_RESULTS).map(u => ({
      id: u.id,
      name: u.name,
      lastname: u.lastname,
      email: u.email,
      department: u.departments ? u.departments.name : '',
      role: u.admin ? 'Admin' : u.manager ? 'Manager' : 'Employee',
      inactive: !!(u.end_date && u.end_date < now)
    }))

    res.set('Cache-Control', 'no-store')
    res.json({ users: items, truncated })
  } catch (error) {
    console.error('User lookup failed:', error)
    res.status(500).json({ error: 'Lookup failed' })
  }
})

module.exports = router
