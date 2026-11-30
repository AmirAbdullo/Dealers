/**
 * CarfoxPeriodPicker: Day / Week / Month / Year presets + a custom date range, in Egypt (Cairo) calendar days.
 * Shared by the dealer Leads + Period report pages and the admin Market report.
 *
 *   var picker = CarfoxPeriodPicker.mount(containerEl, {
 *     initial: 'month',                      // 'day' | 'week' | 'month' | 'year'
 *     onChange: function (range) { ... }     // { from: 'YYYY-MM-DD', to: 'YYYY-MM-DD', preset, label }
 *   });
 *   picker.get()  -> current range
 *
 * Presets end today: Day = today, Week = last 7 days, Month = last 30 days, Year = the last 12 calendar months
 * (from the 1st of the month 11 months ago, so monthly bars line up). Custom ranges are capped at two years and
 * can't end in the future. The server re-validates every range.
 */
(function (global) {
  'use strict';

  var MAX_DAYS = 731;
  var dayFmt = new Intl.DateTimeFormat('en-CA', { timeZone: 'Africa/Cairo', year: 'numeric', month: '2-digit', day: '2-digit' });
  function today() { return dayFmt.format(new Date()); }
  function addDays(ymd, n) { var d = new Date(ymd + 'T00:00:00Z'); d.setUTCDate(d.getUTCDate() + n); return d.toISOString().slice(0, 10); }
  function span(a, b) { return Math.round((Date.parse(b + 'T00:00:00Z') - Date.parse(a + 'T00:00:00Z')) / 86400000) + 1; }
  function nice(ymd) {
    var d = new Date(ymd + 'T00:00:00Z');
    return d.toLocaleDateString('en-GB', { day: 'numeric', month: 'short', year: 'numeric', timeZone: 'UTC' });
  }
  function labelFor(from, to) { return from === to ? nice(from) : nice(from) + ' – ' + nice(to); }

  function presetRange(preset) {
    var t = today();
    if (preset === 'day') return { from: t, to: t };
    if (preset === 'week') return { from: addDays(t, -6), to: t };
    if (preset === 'year') {
      var y = Number(t.slice(0, 4));
      var m = Number(t.slice(5, 7)) - 11;
      while (m < 1) { m += 12; y -= 1; }
      return { from: y + '-' + String(m).padStart(2, '0') + '-01', to: t };
    }
    return { from: addDays(t, -29), to: t };
  }

  var PRESETS = [
    { key: 'day', label: 'Day' },
    { key: 'week', label: 'Week' },
    { key: 'month', label: 'Month' },
    { key: 'year', label: 'Year' },
    { key: 'custom', label: 'Custom' }
  ];

  function mount(container, opts) {
    opts = opts || {};
    var state = { preset: opts.initial || 'month' };
    var r0 = presetRange(state.preset);
    state.from = r0.from;
    state.to = r0.to;

    container.innerHTML =
      '<div class="flex flex-wrap items-center gap-2">' +
        '<div class="grid grid-cols-5 w-full sm:inline-flex sm:w-auto rounded-lg bg-gray-100 p-1 text-sm font-semibold" role="tablist" aria-label="Period">' +
          PRESETS.map(function (p) {
            return '<button type="button" role="tab" data-preset="' + p.key + '" class="rounded-md px-2 sm:px-3 py-1.5">' + p.label + '</button>';
          }).join('') +
        '</div>' +
        '<span data-range-label class="text-sm text-gray-600"></span>' +
      '</div>' +
      '<form data-custom class="hidden mt-3 flex flex-wrap items-end gap-2 text-sm" novalidate>' +
        '<label class="block">From<input type="date" data-from class="mt-1 block rounded-lg border border-gray-300 px-3 py-2" /></label>' +
        '<label class="block">To<input type="date" data-to class="mt-1 block rounded-lg border border-gray-300 px-3 py-2" /></label>' +
        '<button type="submit" class="rounded-lg bg-blue-700 hover:bg-blue-800 px-4 py-2 font-semibold text-white">Apply</button>' +
        '<p data-error class="hidden w-full text-xs text-red-600" role="alert"></p>' +
      '</form>';

    var q = function (sel) { return container.querySelector(sel); };
    var fromEl = q('[data-from]');
    var toEl = q('[data-to]');

    function paint() {
      container.querySelectorAll('[data-preset]').forEach(function (b) {
        var on = b.getAttribute('data-preset') === state.preset;
        b.setAttribute('aria-selected', on ? 'true' : 'false');
        b.className = 'rounded-md px-2 sm:px-3 py-1.5 ' + (on ? 'bg-white text-gray-900 shadow-sm' : 'text-gray-600 hover:text-gray-900');
      });
      q('[data-custom]').classList.toggle('hidden', state.preset !== 'custom');
      q('[data-range-label]').textContent = labelFor(state.from, state.to);
      var t = today();
      fromEl.max = t;
      toEl.max = t;
      fromEl.value = state.from;
      toEl.value = state.to;
    }
    function emit() {
      paint();
      if (opts.onChange) opts.onChange(get());
    }
    function get() {
      return { from: state.from, to: state.to, preset: state.preset, label: labelFor(state.from, state.to) };
    }

    container.querySelectorAll('[data-preset]').forEach(function (b) {
      b.addEventListener('click', function () {
        var p = b.getAttribute('data-preset');
        state.preset = p;
        if (p === 'custom') { paint(); fromEl.focus(); return; }
        var r = presetRange(p);
        state.from = r.from;
        state.to = r.to;
        emit();
      });
    });
    q('[data-custom]').addEventListener('submit', function (e) {
      e.preventDefault();
      var err = q('[data-error]');
      var f = fromEl.value;
      var t = toEl.value;
      var msg = '';
      if (!f || !t) msg = 'Choose both dates.';
      else if (f > t) msg = 'The start date must be on or before the end date.';
      else if (t > today()) msg = "The end date can't be in the future.";
      else if (span(f, t) > MAX_DAYS) msg = 'Choose a period of at most two years.';
      err.textContent = msg;
      err.classList.toggle('hidden', !msg);
      if (msg) return;
      state.from = f;
      state.to = t;
      emit();
    });

    paint();
    if (opts.onChange) opts.onChange(get());
    return { get: get };
  }

  global.CarfoxPeriodPicker = { mount: mount, today: today, addDays: addDays, span: span, niceDate: nice };
})(typeof window !== 'undefined' ? window : this);
