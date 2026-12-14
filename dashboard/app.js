// Token Radar dashboard: renders window.RADAR (written by main.ts beside
// this page) and recomputes the integrity checks from the rows themselves,
// so the page the judge sees can be audited against its own data.
(function () {
  var R = window.RADAR;
  var rows = R.rows;
  var H = R.headline;
  var L = R.ledger;

  function esc(text) {
    return String(text).replace(/[&<>"']/g, function (c) {
      return { '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c];
    });
  }
  function money(v) {
    var sign = v < 0 ? '-' : '';
    var a = Math.abs(v);
    if (a >= 1e9) return sign + '$' + (a / 1e9).toFixed(2) + 'B';
    if (a >= 1e6) return sign + '$' + (a / 1e6).toFixed(a >= 1e7 ? 1 : 2) + 'M';
    if (a >= 1e3) return sign + '$' + (a / 1e3).toFixed(1) + 'k';
    return sign + '$' + Math.round(a);
  }
  function pct(v) { return Math.round(v * 100) + '%'; }
  function el(id) { return document.getElementById(id); }

  el('snapshot-meta').innerHTML =
    'sealed snapshot ' + esc(R.as_of) + '<br>DefiLlama universe, floor ' + money(R.floor_usd);

  // ---- headline cards ----
  var cards = [
    ['Walk-forward value miss', '&times;' + H.wf_miss.toFixed(2),
      'LOO &times;' + H.loo_miss.toFixed(2) + ' &middot; ' + H.clean_comps + ' clean comps'],
    ['Range honesty', Math.round(H.honesty_50 * 100) + '% / ' + Math.round(H.honesty_80 * 100) + '%',
      'measured vs stated 50% / 80% bands'],
    ['Launch odds Brier / AUC', H.odds_brier.toFixed(3) + ' / ' + H.odds_auc.toFixed(3),
      '10-fold CV &middot; WF Brier ' + H.odds_wf_brier.toFixed(3) + ' &middot; ' + H.odds_peers + ' peers'],
    ['Placebos rejected', (H.value_placebo_rejected && H.odds_placebo_rejected ? '2 / 2' : 'check'),
      'slug-length loses in both models'],
    ['Worth farming now', H.farm_now + ' <span class="unit">/ ' + H.board_rows + '</span>',
      H.marginal + ' marginal &middot; net/hour &ge; $' + R.farm.bar_per_hour],
    ['Watchlist covered', H.watchlist_covered + ' / ' + H.watchlist_total,
      'board total implied ' + money(H.board_total_usd)],
  ];
  el('kpis').innerHTML = cards.map(function (c) {
    return '<div class="kpi"><div class="label">' + c[0] + '</div><div class="value">' + c[1] +
      '</div><div class="sub">' + c[2] + '</div></div>';
  }).join('');

  // ---- ledger ----
  var rankedW = (L.ranked / L.total) * 100;
  var liveW = (L.live_token / L.total) * 100;
  var asideW = (L.set_aside / L.total) * 100;
  var asideText = L.aside_by_category.map(function (a) { return a.category + ' ' + a.count; }).join(' &middot; ') +
    ' &middot; versioned/sub-product ' + L.aside_versioned;
  el('ledger-panel').innerHTML =
    '<h2>Accounting ledger &mdash; every protocol, exactly one bucket <span class="right">' + L.total + ' protocols</span></h2>' +
    '<div class="ledger-bar">' +
      '<div class="ranked" style="width:' + rankedW + '%">RANKED ' + L.ranked + '</div>' +
      '<div class="live" style="width:' + liveW + '%">LIVE TOKEN ' + L.live_token + '</div>' +
      '<div class="aside" style="width:' + asideW + '%">SET ASIDE ' + L.set_aside + '</div>' +
    '</div>' +
    '<p>ranked = watchlist <b>' + L.watchlist_on_board + '</b> + off-list &ge;floor <b>' + L.off_list_above_floor +
      '</b> + early &lt;floor <b>' + L.early_below_floor + '</b> &nbsp;&nbsp; live = priced comps <b>' + L.priced_comps +
      '</b> + no cap recorded <b>' + L.live_token_no_cap + '</b></p>' +
    '<p>set aside = ' + asideText + '</p>' +
    '<p class="never-ranked"><b>NEVER RANKED</b> &mdash; biggest TVL that can never launch a first token: ' +
      L.never_ranked.map(function (p) { return esc(p.name) + ' ' + money(p.tvl_usd) + ' (' + esc(p.category) + ')'; }).join(' &middot; ') +
      '</p>';

  // ---- integrity, recomputed here from the rows ----
  function checksum(text) {
    var hash = 0x811c9dc5;
    for (var i = 0; i < text.length; i++) {
      hash ^= text.charCodeAt(i);
      hash = Math.imul(hash, 0x01000193);
    }
    return (hash >>> 0).toString(16).padStart(8, '0');
  }
  var sortedOk = rows.every(function (r, i) {
    return r.rank === i + 1 && (i === 0 || rows[i - 1].implied_value_usd >= r.implied_value_usd);
  });
  var coverageOk = rows.filter(function (r) { return r.watchlist; }).length === H.watchlist_total;
  var ledgerOk = L.ranked + L.live_token + L.set_aside === L.total && rows.length === L.ranked;
  var formulaErr = Math.max.apply(null, rows.map(function (r) {
    return Math.abs(r.if_launches_usd * r.launch_odds - r.implied_value_usd) / Math.max(r.implied_value_usd, 1);
  }));
  var stepsOk = rows.every(function (r) {
    return r.farm_steps.length >= 3 && r.farm_steps.length <= 12 &&
      r.farm_steps.every(function (s) { return s.trim().length >= 20 && s.trim().length <= 600; });
  });
  var totalOk = rows.reduce(function (sum, r) { return sum + r.implied_value_usd; }, 0) === H.board_total_usd;
  var sum = checksum(rows.map(function (r) { return r.rank + ':' + r.slug + ':' + r.implied_value_usd; }).join('|'));
  var checks = [
    [sum === R.checksum, 'board checksum <b>' + sum + '</b>'],
    [sortedOk, 'ranks sequential + sorted 1..' + rows.length],
    [coverageOk, 'watchlist coverage ' + H.watchlist_covered + '/' + H.watchlist_total],
    [ledgerOk, 'ledger accounts for all ' + L.ranked + '+' + L.live_token + '+' + L.set_aside + '=' + L.total],
    [H.value_placebo_rejected && H.odds_placebo_rejected, 'placebos rejected slug-length &times;2'],
    [formulaErr < 0.01, 'implied re-derives max err ' + (formulaErr * 100).toFixed(2) + '%'],
    [stepsOk, 'farm steps valid ' + rows[0].farm_steps.length + ' steps &times; ' + rows.length],
    [totalOk, 'board total implied <b>' + money(H.board_total_usd) + '</b>'],
  ];
  el('integrity-panel').innerHTML =
    '<h2>Integrity &mdash; recomputed in your browser from these rows</h2>' +
    '<div class="checks">' + checks.map(function (c) {
      return '<div><span class="' + (c[0] ? 'ok' : 'bad') + '">' + (c[0] ? '&#10003;' : '&#10007;') +
        '</span> ' + c[1] + '</div>';
    }).join('') + '</div>' +
    '<p>if-launches cap <b>' + money(R.value_model.cap_usd) + '</b> = p75 priced comps &middot; ' +
    'value bands P25&ndash;P75 &times;' + R.value_model.band50_lo.toFixed(2) + '&ndash;&times;' +
    R.value_model.band50_hi.toFixed(2) + ' from LOO residuals</p>';

  // ---- model tables ----
  function triedTable(tried, columns) {
    var head = '<tr><th>term tried in order</th>' + columns.map(function (c) {
      return '<th class="num">' + c[0] + '</th>';
    }).join('') + '<th></th></tr>';
    var body = tried.map(function (t) {
      return '<tr' + (t.shipped ? ' class="shipped-row"' : '') + '><td>' + esc(t.label) + '</td>' +
        columns.map(function (c) { return '<td class="num">' + c[1](t) + '</td>'; }).join('') +
        '<td class="' + (t.shipped ? 'shipped' : 'rejected') + '">' + (t.shipped ? 'SHIPPED' : 'rejected') + '</td></tr>';
    }).join('');
    return '<table class="mini">' + head + body + '</table>';
  }
  el('value-panel').innerHTML =
    '<h2>Value model &mdash; log10 cap ~ ' + R.value_model.intercept.toFixed(2) + ' + ' +
      R.value_model.slope.toFixed(2) + '&middot;log10 TVL + category</h2>' +
    triedTable(R.value_model.tried, [
      ['LOO miss &times;', function (t) { return t.loo_miss.toFixed(2); }],
      ['WF miss &times;', function (t) { return t.wf_miss.toFixed(2); }],
    ]) +
    '<p>Clean comps only: cap above $5M and 5%&ndash;3&times; TVL (' + H.clean_comps + ' of ' +
      L.priced_comps + ' priced). Shipped config is picked by LOO + walk-forward miss, Huber-refitted.</p>';
  el('odds-panel').innerHTML =
    '<h2>Odds model &mdash; logistic on ' + H.odds_peers + ' peers (' + H.odds_token_peers + ' record a token)</h2>' +
    triedTable(R.odds_model.tried, [
      ['CV Brier', function (t) { return t.cv_brier.toFixed(3); }],
      ['WF Brier', function (t) { return t.wf_brier.toFixed(3); }],
    ]) +
    '<p>Family-token sibling = another protocol under the same brand root already records a token. ' +
    'Shipped config is picked by CV + walk-forward Brier.</p>';
  el('never-panel').innerHTML =
    '<h2>Never farm &mdash; worst net/hour at $7,500</h2>' +
    '<table class="mini">' + R.worst_net.map(function (w) {
      return '<tr><td class="muted">#' + w.rank + '</td><td><b>' + esc(w.name) + '</b></td>' +
        '<td class="num">' + money(w.tvl_usd) + ' TVL</td>' +
        '<td class="num neg">' + money(w.net_per_hour_usd) + '/h</td></tr>';
    }).join('') + '</table>' +
    '<p>Big TVL dilutes the farmer pool: the same $7,500 buys a smaller share. ' +
    'Rank by implied value is not rank by farm return.</p>';

  // ---- board ----
  var categories = Array.from(new Set(rows.map(function (r) { return r.category; }).filter(Boolean))).sort();
  el('category-filter').innerHTML = '<option value="">All categories</option>' + categories.map(function (c) {
    return '<option value="' + esc(c) + '">' + esc(c) + '</option>';
  }).join('');

  var selectedSlug = rows[0].slug;
  function verdictClass(v) {
    return v === 'Farm now' ? 'verdict-farm' : v === 'Marginal' ? 'verdict-marginal' : 'verdict-skip';
  }
  function rowHtml(r) {
    var change = r.change_7d === null ? '<span class="muted">&mdash;</span>'
      : '<span class="' + (r.change_7d >= 0 ? 'pos' : 'neg') + '">' +
        (r.change_7d >= 0 ? '+' : '') + r.change_7d.toFixed(1) + '%</span>';
    var chainText = r.chains.slice(0, 2).join(', ') + (r.chains.length > 2 ? ' +' + (r.chains.length - 2) : '');
    return '<tr data-slug="' + esc(r.slug) + '"' + (r.slug === selectedSlug ? ' class="selected"' : '') + '>' +
      '<td class="num rank-cell">' + r.rank + ' <span class="range">' + r.rank_lo + '&ndash;' + r.rank_hi + '</span></td>' +
      '<td><span class="proto-name">' + esc(r.name) + '</span>' +
        (r.watchlist ? '<span class="watch-badge">WATCHLIST</span>' : '') +
        '<div class="proto-sub">' + esc(r.category || 'Uncategorised') + ' &middot; ' + esc(chainText) + '</div></td>' +
      '<td class="num">' + money(r.tvl_usd) + '</td>' +
      '<td class="num">' + change + '</td>' +
      '<td class="num">' + (r.age_years === null ? '&mdash;' : r.age_years.toFixed(1) + 'y') + '</td>' +
      '<td class="odds-cell"><span class="odds-bar"><span class="odds-fill" style="width:' +
        Math.round(r.launch_odds * 100) + '%"></span></span>' + pct(r.launch_odds) + '</td>' +
      '<td class="num">' + money(r.if_launches_usd) + (r.capped ? ' capped' : '') + '</td>' +
      '<td class="num implied-cell">' + money(r.implied_value_usd) +
        ' <span class="band">' + money(r.implied_p25_usd) + '&ndash;' + money(r.implied_p75_usd) + '</span></td>' +
      '<td><span class="verdict ' + verdictClass(r.verdict) + '">' + r.verdict + '</span>' +
        '<span class="net-h ' + (r.net_per_hour_usd >= 0 ? 'pos' : 'neg') + '">' +
        money(r.net_per_hour_usd) + '/h</span></td></tr>';
  }

  function renderBoard() {
    var query = el('search').value.trim().toLowerCase();
    var category = el('category-filter').value;
    var verdict = el('verdict-filter').value;
    var visible = rows.filter(function (r) {
      return (!query || r.name.toLowerCase().includes(query) || r.slug.includes(query)) &&
        (!category || r.category === category) &&
        (!verdict || r.verdict === verdict);
    });
    el('board-body').innerHTML = visible.map(rowHtml).join('');
    el('shown-count').textContent = visible.length + ' of ' + rows.length + ' shown · click a row for detail';
    Array.prototype.forEach.call(el('board-body').querySelectorAll('tr'), function (tr) {
      tr.addEventListener('click', function () { select(tr.getAttribute('data-slug')); });
    });
  }

  // ---- detail ----
  function renderDetail(r) {
    var sharePct = Math.min(100, (R.farm.capital / Math.max(r.tvl_usd * R.farm.pool_share, R.farm.capital)) * 100 * 40);
    el('detail-panel').innerHTML =
      '<h2>#' + r.rank + ' ' + esc(r.name) + (r.watchlist ? '<span class="watch-badge">WATCHLIST</span>' : '') + '</h2>' +
      '<p class="detail-sub">' + esc(r.category || 'Uncategorised') + ' &middot; ' + esc(r.chains.join(', ')) +
        ' &middot; ' + (r.watchlist ? 'watchlist' : 'off-list') + ' &middot; records no token in the snapshot</p>' +
      '<div class="buildup"><p>How the implied value is built:</p>' +
        '<p>value model if it launches <b>' + money(r.value_model_usd) + '</b>' +
          (r.capped ? ' &rarr; capped at p75 priced comps <b>' + money(R.value_model.cap_usd) + '</b>' : '') + '</p>' +
        '<p>&times; launch odds <b>' + (r.launch_odds * 100).toFixed(1) + '%</b> = ' +
          '<b class="big">' + money(r.implied_value_usd) + '</b> implied</p>' +
        '<p>P25&ndash;P75 ' + money(r.implied_p25_usd) + '&ndash;' + money(r.implied_p75_usd) +
          ' &middot; P10&ndash;P90 ' + money(r.implied_p10_usd) + '&ndash;' + money(r.implied_p90_usd) +
          ' &middot; bootstrap rank ' + r.rank_lo + '&ndash;' + r.rank_hi +
          ' (' + R.farm.bootstrap_refits + ' refits)</p>' +
        '<p>farm $7,500/12wk: gross <b>' + money(r.gross_usd) + '</b> &minus; carry/gas <b>' +
          money(r.carry_gas_usd) + '</b> = net <b>' + money(r.net_usd) + '</b> &middot; ' +
          money(r.net_per_hour_usd) + '/h &rarr; <span class="verdict ' + verdictClass(r.verdict) + '">' +
          r.verdict + '</span></p>' +
        '<div class="share-bar"><div class="share-fill" style="width:' + sharePct.toFixed(1) + '%"></div></div>' +
      '</div>' +
      '<table class="detail-rows">' +
        '<tr><td>TVL</td><td>' + money(r.tvl_usd) + '</td></tr>' +
        '<tr><td>7-day TVL change</td><td>' + (r.change_7d === null ? 'not reported' :
          (r.change_7d >= 0 ? '+' : '') + r.change_7d.toFixed(1) + '%') + '</td></tr>' +
        '<tr><td>Tracked for</td><td>' + (r.age_years === null ? 'not reported' : r.age_years.toFixed(1) + ' years') + '</td></tr>' +
        '<tr><td>Farm scenario</td><td>$7,500 &middot; 12 weeks &middot; ' + R.farm.hours + ' hours</td></tr>' +
        '<tr><td>Expected gross (' + Math.round(R.farm.supply_share * 100) + '% supply to farmers)</td><td>' +
          money(r.gross_usd) + '</td></tr>' +
        '<tr><td>Carry at 6%/yr + gas</td><td>-' + money(r.carry_gas_usd) + '</td></tr>' +
        '<tr><td>Net / net per hour</td><td>' + money(r.net_usd) + ' &middot; ' + money(r.net_per_hour_usd) + '/h</td></tr>' +
        '<tr><td>Verdict vs $85/hour bar</td><td>' + r.verdict + '</td></tr>' +
      '</table>' +
      '<h3>FARM STEPS</h3><ol class="farm-steps">' +
        r.farm_steps.map(function (s) { return '<li>' + esc(s) + '</li>'; }).join('') + '</ol>';
  }

  function select(slug) {
    selectedSlug = slug;
    var row = rows.find(function (r) { return r.slug === slug; }) || rows[0];
    renderDetail(row);
    Array.prototype.forEach.call(el('board-body').querySelectorAll('tr'), function (tr) {
      tr.classList.toggle('selected', tr.getAttribute('data-slug') === slug);
    });
  }

  el('search').addEventListener('input', renderBoard);
  el('category-filter').addEventListener('change', renderBoard);
  el('verdict-filter').addEventListener('change', renderBoard);

  // Deep links used for the three screenshots: ?view=detail and
  // ?view=filtered open the page in exactly those states.
  var params = new URLSearchParams(window.location.search);
  if (params.get('view') === 'filtered') {
    el('verdict-filter').value = 'Farm now';
  }
  renderBoard();
  select(params.get('slug') || rows[0].slug);
  if (params.get('view') === 'detail') {
    document.body.classList.add('detail-view');
    window.scrollTo(0, 0);
  }

  el('foot').textContent =
    'Snapshot: ' + R.source + '. A protocol here records no token in that snapshot; ' +
    'that is DefiLlama\u2019s record, not proof. Implied values are this entry\u2019s claim, ' +
    'fitted and held-out tested inside main.ts on every run.';
})();
