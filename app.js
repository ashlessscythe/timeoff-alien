require('dotenv').config()
const express = require('express')
const path = require('path')
const logger = require('morgan')
const cookieParser = require('cookie-parser')
const bodyParser = require('body-parser')
const moment = require('moment')
const _handlebars = require('handlebars')
const compression = require('compression')
const favicon = require('serve-favicon')
const {
  allowInsecurePrototypeAccess
} = require('@handlebars/allow-prototype-access')

const i18n = require('./i18n')
const prisma = require('./lib/prisma/client')

const app = express()

// Use compression
app.use(compression())

// Add Content Security Policy (removed since it blocks internal api req {leave reject and approve})
// app.use((req, res, next) => {
//   res.setHeader(
//     'Content-Security-Policy',
//     "default-src 'self'; script-src 'self' 'unsafe-inline' 'unsafe-eval' https://*.cloudflareinsights.com; style-src 'self' 'unsafe-inline' https://fonts.googleapis.com; font-src 'self' https://fonts.gstatic.com; img-src 'self' data:; connect-src 'self' https://*.cloudflareinsights.com"
//   );
//   next();
// });

// Rest of the app.js content remains unchanged
const baseHelpers = require('./lib/view/helpers')()

// View engine setup
const handlebars = require('express-handlebars').create({
  defaultLayout: 'main',
  extname: '.hbs',
  helpers: {
    ...baseHelpers,
    __: function() {
      return i18n.__.apply(this, arguments)
    },
    __n: function() {
      return i18n.__n.apply(this, arguments)
    }
  },
  handlebars: allowInsecurePrototypeAccess(_handlebars),
  runtimeOptions: {
    allowedProtoProperties: {
      full_name: true,
      name: true,
      get_leave_type_name: true,
      get_start_leave_day: true,
      get_end_leave_day: true,
      ldap_auth_enabled: true,
      pending_email: true,
      email_change_expires: true
    },
    allowedProtoMethods: {
      full_name: true,
      name: true,
      get_leave_type_name: true,
      get_start_leave_day: true,
      get_end_leave_day: true,
      ldap_auth_enabled: true
    }
  }
})

// Language change route
app.get('/lang/:locale', (req, res) => {
  if (!['en', 'es'].includes(req.params.locale)) {
    return res.redirect('/')
  }
  res.cookie('lang', req.params.locale, {
    maxAge: 900000,
    httpOnly: true,
    sameSite: 'lax',
    secure: app.get('env') === 'production'
  })
  res.redirect('back')
})

app.engine('.hbs', handlebars.engine)
app.set('view engine', '.hbs')

// Add single reference to the model into application object
// and reuse it whenever an access to DB is needed
app.set('db_model', require('./lib/model/db'))

app.use(favicon(path.join(__dirname, 'public', 'favicon.ico')))

// Use 'combined' format for production logging
app.use(logger(app.get('env') === 'production' ? 'combined' : 'dev'))

app.use(bodyParser.json())
app.use(bodyParser.urlencoded({ extended: false }))
app.use(cookieParser())

// Serve static files with caching headers
app.use(
  express.static(path.join(__dirname, 'public'), {
    maxAge: app.get('env') === 'production' ? '1d' : 0,
    setHeaders: (res, path) => {
      if (
        path.endsWith('.html') ||
        path.endsWith('/sw.js') ||
        path.endsWith('.webmanifest')
      ) {
        res.setHeader('Cache-Control', 'no-cache')
      }
    }
  })
)

// Setup authentication mechanism
const passport = require('./lib/passport')()

const { createSessionMiddleware } = require('./lib/session/expressSession')
app.use(createSessionMiddleware())
app.use(passport.initialize())
app.use(passport.session())

// Custom middlewares
//
// Make sure session and user objects are available in templates
app.use(function(req, res, next) {
  // Get today given user's timezone
  let today

  if (req.user && req.user.company) {
    today = req.user.company.get_today()
  } else {
    today = moment.utc()
  }

  res.locals.session = req.session
  res.locals.logged_user = req.user
  res.locals.url_to_the_site_root = '/'
  // set header from env or default to static string
  res.locals.header_title = process.env.HEADER_TITLE || 'Time Off Requests'
  res.locals.cookie_banner_enabled =
    process.env.COOKIE_BANNER_ENABLED !== 'false'
  // set branding url
  res.locals.branding_url = process.env.BRANDING_URL || 'https://timeoff.com'
  // For book leave request modal
  res.locals.booking_start = today
  res.locals.booking_end = today
  res.locals.keep_team_view_hidden = !!(
    req.user &&
    req.user.company.is_team_view_hidden &&
    !req.user.admin
  )

  next()
})

const {
  getEffectiveAllowedLeaveTypeIds,
  parseExplicitLeaveTypeIds
} = require('./lib/route/leaveTypeRules')
const { sortLeaveTypes } = require('./lib/util/leaveTypeSort')

function attachLeaveTypesForBookingModal(user, leaveTypeRows) {
  if (!user || !user.company) return

  if (
    user._company_with_leave_types_loaded &&
    Array.isArray(user.company.leave_types) &&
    user.company.leave_types.length > 0
  ) {
    return
  }

  user.company.leave_types = sortLeaveTypes(leaveTypeRows || [], user.company)
}

app.use(async function(req, res, next) {
  if (!req.user) {
    res.locals.allowed_increments_by_user = {}
    res.locals.allowed_non_default_increments_by_leave_type = {}
    res.locals.allowed_leave_type_ids_by_user = {}
    return next()
  }

  // Booking-modal maps are only needed when rendering HTML that includes the
  // leave form. Skipping this on POST/PUT/etc. avoids loading every managed
  // user on leave submit (was dominating /calendar/bookleave/ latency).
  const method = (req.method || 'GET').toUpperCase()
  if (method !== 'GET' && method !== 'HEAD') {
    res.locals.allowed_increments_by_user = {}
    res.locals.allowed_non_default_increments_by_leave_type = {}
    res.locals.allowed_leave_type_ids_by_user = {}
    return next()
  }

  // Redirect-only routes never render the book-leave modal.
  const path = (req.path || '').replace(/\/+$/, '') || '/'
  if (path === '/' || path === '/logout') {
    res.locals.allowed_increments_by_user = {}
    res.locals.allowed_non_default_increments_by_leave_type = {}
    res.locals.allowed_leave_type_ids_by_user = {}
    return next()
  }

  try {
    let userIds = []

    if (req.user.is_admin() || req.user.is_manager()) {
      await req.user.ensure_supervised_users()
      userIds = Array.from(
        new Set(
          (req.user.supervised_users || [])
            .map(user => user && user.id)
            .filter(id => typeof id === 'number')
        )
      )
    } else {
      userIds = [req.user.id]
    }

    if (userIds.length === 0) {
      res.locals.allowed_increments_by_user = {}
      res.locals.allowed_leave_type_ids_by_user = {}
      const leaveTypesOnly = await prisma.leave_types.findMany({
        where: { company_id: req.user.company_id },
        select: {
          id: true,
          name: true,
          manager_only: true,
          allow_non_default_increments: true,
          sort_order: true
        }
      })
      attachLeaveTypesForBookingModal(req.user, leaveTypesOnly)
      return next()
    }

    const [usersWithDepartments, leaveTypes] = await Promise.all([
      prisma.users.findMany({
        where: { id: { in: userIds } },
        select: {
          id: true,
          departments: {
            select: {
              allowed_increments: true,
              department_leave_types: {
                select: { leave_type_id: true }
              }
            }
          }
        }
      }),
      prisma.leave_types.findMany({
        where: { company_id: req.user.company_id },
        select: {
          id: true,
          name: true,
          manager_only: true,
          allow_non_default_increments: true,
          sort_order: true
        }
      })
    ])

    attachLeaveTypesForBookingModal(req.user, leaveTypes)

    const allCompanyLeaveTypeIds = leaveTypes.map(leaveType => leaveType.id)

    const allowedByUser = {}
    usersWithDepartments.forEach(user => {
      let allowed = ['full_day', 'half_day']
      if (user.departments && user.departments.allowed_increments) {
        try {
          const parsed = JSON.parse(user.departments.allowed_increments)
          if (Array.isArray(parsed) && parsed.length > 0) {
            allowed = parsed
          }
        } catch (error) {
          console.error(
            'Failed to parse allowed_increments for user ' + user.id + ':',
            error
          )
        }
      }
      allowedByUser[user.id] = allowed
    })

    res.locals.allowed_increments_by_user = allowedByUser

    const allowedLeaveTypesByUser = {}
    usersWithDepartments.forEach(user => {
      const explicitIds = user.departments
        ? parseExplicitLeaveTypeIds(user.departments)
        : []
      allowedLeaveTypesByUser[user.id] = getEffectiveAllowedLeaveTypeIds({
        explicitIds,
        allCompanyLeaveTypeIds
      })
    })
    res.locals.allowed_leave_type_ids_by_user = allowedLeaveTypesByUser

    const allowNonDefaultByLeaveType = {}
    leaveTypes.forEach(leaveType => {
      allowNonDefaultByLeaveType[
        leaveType.id
      ] = !!leaveType.allow_non_default_increments
    })
    res.locals.allowed_non_default_increments_by_leave_type = allowNonDefaultByLeaveType
    return next()
  } catch (error) {
    console.error('Failed to load allowed increments by user:', error)
    res.locals.allowed_increments_by_user = {}
    res.locals.allowed_non_default_increments_by_leave_type = {}
    res.locals.allowed_leave_type_ids_by_user = {}
    return next()
  }
})

app.use(function(_req, res, next) {
  const isProduction = app.get('env') === 'production'
  res.locals.custom_java_script = [
    '/js/bootstrap-datepicker.js',
    '/js/popover-initializer.js', // popups
    isProduction ? '/js/global.min.js' : '/js/global.js',
    '/js/book-leave-modal.js',
    '/js/edit-leave-modal.js',
    '/js/leave-request-confirm.js'
  ]
  res.locals.custom_css = ['/css/bootstrap-datepicker3.standalone.css']
  if (isProduction) {
    res.locals.custom_css.push('/css/style.min.css')
  } else {
    res.locals.custom_css.push('/css/style.css')
  }
  next()
})

// Enable flash messages within session
app.use(require('./lib/middleware/flash_messages'))

app.use(require('./lib/middleware/session_aware_redirect'))

// Here will be publicly accessible routes

app.use('/feed/', require('./lib/route/feed'))

app.use('/integration/v1/', require('./lib/route/integration_api')(passport))

// Terms of Service route
app.use('/', require('./lib/route/terms'))

app.use(
  '/',
  require('./lib/route/login')(passport),

  // All rotes bellow are only for authenticated users
  require('./lib/route/dashboard')
)

app.use('/api/v1/', require('./lib/route/api'))
app.use('/api/v1/notifications', require('./lib/route/api/notifications'))
app.use('/api/v1/user-lookup', require('./lib/route/api/userLookup'))

app.use('/calendar/', require('./lib/route/calendar'))

app.use('/settings/', require('./lib/route/settings'))

// '/settings/' path is quite big hence there are two modules providing handlers for it
app.use('/settings/', require('./lib/route/departments'))
app.use('/settings/', require('./lib/route/bankHolidays'))
app.use('/settings/', require('./lib/route/bulkAdjust'))

app.use(
  '/users/',
  // Order of following requires for /users/ matters
  require('./lib/route/users/summary'),
  require('./lib/route/users')
)

app.use('/requests/', require('./lib/route/requests'))

app.use('/audit/', require('./lib/route/audit'))

app.use('/reports/', require('./lib/route/reports'))

app.use('/me/', require('./lib/route/me'))

app.use('/messages/', require('./lib/route/messages'))

// catch 404
app.use(function(req, res, next) {
  res.render('not_found')
})

// error handlers

// development error handler
// will print stacktrace
if (app.get('env') === 'development') {
  app.use(function(err, req, res, next) {
    console.error(err)
    res.status(err.status || 500)
    res.render('error', {
      message: err.message,
      error: err
    })
  })
}

// production error handler
// no stacktraces leaked to user
app.use(function(err, req, res, next) {
  console.error(err)
  res.status(err.status || 500)
  res.render('error', {
    message: err.message,
    error: {}
  })
})

module.exports = app
