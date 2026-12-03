/* Admin-only quick user lookup modal (loaded only for admins). */
(function () {
  'use strict'
  var DEBOUNCE_MS = 300
  var $modal = $('#user_lookup_modal')
  if (!$modal.length) return

  var $input = $('#user_lookup_input')
  var $status = $('#user_lookup_status')
  var $results = $('#user_lookup_results')
  var $actions = $('#user_lookup_actions')
  var $actionList = $('#user_lookup_action_list')
  var $selected = $('#user_lookup_selected')
  var timer = null
  var reqSeq = 0
  var cache = {}
  var users = []
  var lastQuery = null

  function esc(s) {
    return $('<div>').text(s == null ? '' : String(s)).html()
  }

  function render(data) {
    users = data.users
    if (!users.length) {
      $results.empty()
      $status.text('No users found')
      return
    }
    $status.text(users.length + (data.truncated ? '+' : '') + ' user' + (users.length === 1 ? '' : 's') +
      (data.truncated ? ' (refine search to narrow)' : ''))
    $results.html(users.map(function (u, i) {
      var badges = '<span class="ul-badges">' +
        (u.inactive ? '<span class="label label-default">Inactive</span> ' : '') +
        (u.role !== 'Employee' ? '<span class="label label-info">' + esc(u.role) + '</span>' : '') +
        '</span>'
      return '<li class="list-group-item" data-idx="' + i + '" tabindex="0">' + badges +
        '<span class="ul-name">' + esc(u.name) + ' ' + esc(u.lastname) + '</span>' +
        '<span class="ul-sub">' + esc(u.email) + (u.department ? ' · ' + esc(u.department) : '') + '</span></li>'
    }).join(''))
  }

  function search(q) {
    q = q.trim()
    if (q === lastQuery) return
    lastQuery = q
    if (cache[q]) return render(cache[q])
    var seq = ++reqSeq
    $status.text('Searching…')
    $.getJSON('/api/v1/user-lookup', { q: q }).done(function (data) {
      if (seq !== reqSeq) return // stale response
      cache[q] = data
      render(data)
    }).fail(function () {
      if (seq !== reqSeq) return
      lastQuery = null
      $status.text('Search failed. Please try again.')
    })
  }

  function showActions(u) {
    var base = '/users/edit/' + u.id + '/'
    var items = [
      ['fa-envelope-o', 'Email', 'mailto:' + u.email],
      ['fa-calendar', 'Calendar', base + 'calendar/'],
      ['fa-clock-o', 'Schedule', base + 'schedule/'],
      ['fa-plane', 'Leave requests', base + 'absences/'],
      ['fa-pencil', 'Edit user', base]
    ]
    $selected.text(u.name + ' ' + u.lastname + ' — ' + u.email)
    $actionList.html(items.map(function (it) {
      return '<a class="list-group-item" href="' + esc(it[2]) + '"><span class="fa ' + it[0] + '"></span>' + it[1] + '</a>'
    }).join(''))
    $results.addClass('hidden')
    $status.addClass('hidden')
    $input.addClass('hidden')
    $actions.removeClass('hidden')
  }

  function showList() {
    $actions.addClass('hidden')
    $results.removeClass('hidden')
    $status.removeClass('hidden')
    $input.removeClass('hidden').focus()
  }

  $input.on('input', function () {
    clearTimeout(timer)
    var v = $input.val()
    timer = setTimeout(function () { search(v) }, DEBOUNCE_MS)
  })
  $input.on('keydown', function (e) {
    if (e.which === 13) { // Enter: search now, or open the only result
      clearTimeout(timer)
      if (users.length === 1 && $input.val().trim() === lastQuery) return showActions(users[0])
      search($input.val())
    }
  })
  $results.on('click keydown', '.list-group-item', function (e) {
    if (e.type === 'keydown' && e.which !== 13) return
    showActions(users[$(this).data('idx')])
  })
  $('#user_lookup_back').on('click', showList)

  $modal.on('show.bs.modal', function () {
    cache = {} // fresh data on every open
    lastQuery = null
    showList()
    search($input.val())
  })
  $modal.on('shown.bs.modal', function () { $input.focus().select() })

  // Ctrl/Cmd+K opens the lookup
  $(document).on('keydown', function (e) {
    if ((e.ctrlKey || e.metaKey) && String(e.key).toLowerCase() === 'k') {
      e.preventDefault()
      $modal.modal('toggle')
    }
  })
})()
