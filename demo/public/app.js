// Demo frontend: a small search box that calls the local demo server.
// Vanilla JS, no framework, no CDN, no build step.
/* global document, window, Event */

(function () {
  'use strict';

  var form = document.getElementById('searchForm');
  var input = document.getElementById('q');
  var button = document.getElementById('searchBtn');
  var statusEl = document.getElementById('status');
  var resultsEl = document.getElementById('results');
  var resultList = document.getElementById('resultList');
  var emptyEl = document.getElementById('empty');
  var countEl = document.getElementById('resultsCount');
  var metaEl = document.getElementById('resultsMeta');
  var corpusLabel = document.getElementById('corpusLabel');
  var examples = document.getElementById('examples');

  var MAX_LEN = 200;
  var requestToken = 0;

  function escapeHtml(value) {
    return String(value)
      .replace(/&/g, '&amp;')
      .replace(/</g, '&lt;')
      .replace(/>/g, '&gt;')
      .replace(/"/g, '&quot;')
      .replace(/'/g, '&#39;');
  }

  // Escape, then wrap each query token occurrence in <mark>. Query tokens are
  // split on whitespace; each token is matched case-insensitively.
  function highlight(text, query) {
    var safe = escapeHtml(text == null ? '' : text);
    var tokens = String(query)
      .split(/\s+/)
      .map(function (t) {
        return t.trim();
      })
      .filter(Boolean)
      .sort(function (a, b) {
        return b.length - a.length;
      });
    if (tokens.length === 0) return safe;
    var pattern = tokens
      .map(function (t) {
        return t.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
      })
      .join('|');
    try {
      var re = new RegExp('(' + pattern + ')', 'gi');
      return safe.replace(re, '<mark>$1</mark>');
    } catch {
      return safe;
    }
  }

  function setStatus(kind, message) {
    statusEl.hidden = false;
    statusEl.className = 'status' + (kind === 'error' ? ' error' : '');
    if (kind === 'loading') {
      statusEl.innerHTML = '<span class="loader"></span>' + escapeHtml(message);
    } else {
      statusEl.textContent = message;
    }
  }

  function clearStatus() {
    statusEl.hidden = true;
    statusEl.textContent = '';
    statusEl.className = 'status';
  }

  function setBusy(busy) {
    button.disabled = busy;
    button.textContent = busy ? '搜索中…' : '搜索';
  }

  function renderResults(results, query, elapsedMs) {
    resultList.innerHTML = '';
    if (!results || results.length === 0) {
      resultsEl.hidden = true;
      emptyEl.hidden = false;
      return;
    }
    emptyEl.hidden = true;
    resultsEl.hidden = false;
    countEl.textContent = '共 ' + results.length + ' 条结果';
    metaEl.textContent = '查询「' + query + '」 · ' + elapsedMs + ' ms';

    results.forEach(function (row, index) {
      var li = document.createElement('li');
      li.className = 'result';

      var head = document.createElement('div');
      head.className = 'result-head';

      var title = document.createElement('h2');
      title.className = 'result-title';
      title.textContent = row.title || row.path || '(无标题)';
      head.appendChild(title);

      var score = document.createElement('span');
      score.className = 'result-score';
      var scoreNum = typeof row.score === 'number' ? row.score : null;
      var rankNum = typeof row.rank === 'number' ? row.rank : index + 1;
      score.textContent = '#' + rankNum + (scoreNum !== null ? ' · ' + scoreNum.toFixed(3) : '');
      score.title = 'rank ' + rankNum + (scoreNum !== null ? '，score ' + scoreNum : '');
      head.appendChild(score);

      li.appendChild(head);

      var pathEl = document.createElement('div');
      pathEl.className = 'result-path';
      pathEl.textContent = (row.path || '') + (row.source ? '  [' + row.source + ']' : '');
      li.appendChild(pathEl);

      var snippet = document.createElement('p');
      snippet.className = 'result-snippet';
      snippet.innerHTML = highlight(row.snippet || '', query);
      li.appendChild(snippet);

      resultList.appendChild(li);
    });
  }

  function renderError(message) {
    resultsEl.hidden = true;
    emptyEl.hidden = true;
    setStatus('error', message);
  }

  function runSearch(query) {
    query = String(query || '').trim();
    if (query === '') {
      renderError('请输入搜索关键词。');
      return;
    }
    if (query.length > MAX_LEN) {
      renderError('关键词最多 ' + MAX_LEN + ' 个字符。');
      return;
    }

    var token = ++requestToken;
    resultsEl.hidden = true;
    emptyEl.hidden = true;
    setBusy(true);
    setStatus('loading', '正在检索「' + query + '」…');

    var started = performance.now();
    var url = '/search?q=' + encodeURIComponent(query) + '&limit=10';

    fetch(url, { headers: { Accept: 'application/json' } })
      .then(function (resp) {
        return resp.text().then(function (text) {
          var body;
          try {
            body = text ? JSON.parse(text) : null;
          } catch {
            throw new Error('服务返回了非 JSON 内容（HTTP ' + resp.status + '）');
          }
          if (!resp.ok) {
            var detail = body && body.error ? body.error : 'HTTP ' + resp.status;
            throw new Error(detail);
          }
          if (!Array.isArray(body)) {
            throw new Error('服务返回格式异常：期望数组');
          }
          return body;
        });
      })
      .then(function (results) {
        if (token !== requestToken) return;
        clearStatus();
        renderResults(results, query, Math.round(performance.now() - started));
      })
      .catch(function (error) {
        if (token !== requestToken) return;
        renderError('搜索失败：' + (error && error.message ? error.message : String(error)));
      })
      .finally(function () {
        if (token === requestToken) setBusy(false);
      });
  }

  form.addEventListener('submit', function (event) {
    event.preventDefault();
    var query = input.value.trim();
    var url = new URL(window.location.href);
    if (query) {
      url.searchParams.set('q', query);
    } else {
      url.searchParams.delete('q');
    }
    window.history.replaceState(null, '', url.toString());
    runSearch(query);
  });

  examples.addEventListener('click', function (event) {
    var target = event.target;
    if (target && target.classList && target.classList.contains('chip')) {
      input.value = target.getAttribute('data-q') || '';
      form.dispatchEvent(new Event('submit', { cancelable: true }));
    }
  });

  // Populate the corpus label from /healthz (non-fatal if it fails).
  fetch('/healthz')
    .then(function (r) {
      return r.json();
    })
    .then(function (body) {
      if (body && body.corpus) {
        corpusLabel.textContent = '语料：' + body.corpus;
      }
    })
    .catch(function () {
      /* ignore */
    });

  // Auto-run a query from ?q=... (handy for screenshots and sharing links).
  var initial = new URL(window.location.href).searchParams.get('q');
  if (initial) {
    input.value = initial;
    runSearch(initial);
  } else {
    input.focus();
  }
})();
