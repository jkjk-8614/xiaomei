/* 商品研究工作区交互增强：分类筛选、智能搜索（含用途/URL 直达）、自定义来源保存、最近访问与最近采集报告。
   只读写页面 DOM、localStorage 与只读任务列表，不干扰 commerce-analysis.js 的采集与标签逻辑。 */
(function () {
  var grid = document.getElementById('desktopAppGrid');
  if (!grid) return;

  var RECENT_KEY = 'xiaomei.commerce.recentSources';
  var CUSTOM_KEY = 'xiaomei.commerce.customSources';
  var RECENT_MAX = 6;
  var CUSTOM_MAX = 24;

  var ALLOWED_HOST_SUFFIXES = [
    'dmp.taobao.com', 'taobao.com', 'tmall.com', 'tb.cn', '1688.com',
    'jd.com', 'jingdong.com', 'jd.hk', 'joybuy.com', 'yiyaojd.com', '360buy.com', '360buyimg.com', 'jdpay.com', '3.cn',
    'xiaohongshu.com', 'rednote.com', 'douyin.com',
    'amazon.com', 'amazon.cn', 'amazon.co.uk', 'amazon.de', 'amazon.fr', 'amazon.it', 'amazon.es', 'amazon.ca',
    'amazon.com.au', 'amazon.co.jp', 'amazon.in', 'amazon.com.mx', 'amazon.com.br', 'amazon.nl', 'amazon.pl',
    'amazon.se', 'amazon.sg', 'amazon.ae', 'amazon.sa', 'amazon.tr', 'amazon.eg',
    'tiktok.com', 'tiktokshop.com',
    'temu.com', 'temu.co.uk', 'temu.de', 'temu.fr', 'temu.it', 'temu.es', 'temu.nl', 'temu.pl', 'temu.se',
    'temu.au', 'temu.ca', 'temu.mx', 'temu.cl', 'temu.co', 'temu.com.br', 'temu.jp', 'temu.kr',
    'shopee.com', 'shopee.co.id', 'shopee.sg', 'shopee.co.th', 'shopee.co.my', 'shopee.vn', 'shopee.ph',
    'shopee.tw', 'shopee.com.br', 'shopee.cl', 'shopee.pl',
    'ozon.ru', 'ozon.com',
    'ebay.com', 'ebay.co.uk', 'ebay.de', 'ebay.fr', 'ebay.it', 'ebay.es', 'ebay.ca', 'ebay.com.au',
    'ebay.at', 'ebay.be', 'ebay.ch', 'ebay.ie', 'ebay.nl', 'ebay.pl', 'ebay.com.sg', 'ebay.com.my', 'ebay.ph', 'ebay.in',
    'aliexpress.com', 'aliexpress.ru', 'aliexpress.us',
    'shein.com', 'shein.co.uk', 'shein.de', 'shein.fr', 'shein.it', 'shein.es'
  ];

  var LOCAL_APP_IDS = { files: true, tasks: true, ai: true };
  var VALID_GROUPS = { sourcing: true, operations: true, content: true, crossborder: true };

  var search = document.getElementById('desktopAppSearch');
  var searchClear = document.getElementById('desktopSearchClear');
  var searchKbd = document.getElementById('desktopSearchKbd');
  var filterBar = document.getElementById('workspaceFilterBar');
  var filterPills = document.getElementById('workspaceFilterPills');
  var filterStatus = document.getElementById('workspaceFilterStatus');
  var emptyState = document.getElementById('desktopEmptyState');
  var emptyTitle = document.getElementById('desktopEmptyTitle');
  var emptyHint = document.getElementById('desktopEmptyHint');
  var emptyOpenUrl = document.getElementById('desktopEmptyOpenUrl');
  var emptyReset = document.getElementById('desktopEmptyReset');
  var emptyAdd = document.getElementById('desktopEmptyAdd');

  var dialog = document.getElementById('desktopAddDialog');
  var form = document.getElementById('desktopAddForm');
  var urlField = document.getElementById('desktopAddUrl');
  var nameField = document.getElementById('desktopAddName');
  var groupField = document.getElementById('desktopAddGroup');
  var noteField = document.getElementById('desktopAddNote');
  var saveField = document.getElementById('desktopAddSave');
  var submitBtn = document.getElementById('desktopAddSubmit');
  var errorBox = document.getElementById('desktopAddError');

  var recentClearBtn = document.getElementById('railRecentClear');
  var jobsAllBtn = document.getElementById('railJobsAll');

  var activeGroup = 'all';
  var lastFocusedBeforeDialog = null;

  function escapeHtml(value) {
    return String(value == null ? '' : value)
      .replace(/&/g, '&amp;')
      .replace(/</g, '&lt;')
      .replace(/>/g, '&gt;')
      .replace(/"/g, '&quot;')
      .replace(/'/g, '&#39;');
  }

  function text(node, selector) {
    if (!node) return '';
    var el = node.querySelector(selector);
    return el ? String(el.textContent || '').trim() : '';
  }

  function showToast(message) {
    var toastEl = document.getElementById('toast');
    if (!toastEl || !message) return;
    toastEl.textContent = String(message);
    toastEl.classList.add('is-visible');
    clearTimeout(showToast._timer);
    showToast._timer = setTimeout(function () {
      toastEl.classList.remove('is-visible');
    }, 2400);
  }

  function hostMatchesAllowed(hostname) {
    var host = String(hostname || '').toLowerCase().replace(/\.$/, '');
    if (!host) return false;
    return ALLOWED_HOST_SUFFIXES.some(function (suffix) {
      return host === suffix || host.slice(-(suffix.length + 1)) === '.' + suffix;
    });
  }

  function parseInputUrl(raw) {
    var trimmed = String(raw || '').trim();
    if (!trimmed) return null;
    var candidate = /^https?:\/\//i.test(trimmed) ? trimmed : ('https://' + trimmed);
    try {
      var parsed = new URL(candidate);
      if (!/^https?:$/i.test(parsed.protocol)) return null;
      if (!parsed.hostname || parsed.hostname.indexOf('.') === -1) return null;
      return parsed;
    } catch (e) {
      return null;
    }
  }

  function looksLikeUrl(raw) {
    var value = String(raw || '').trim();
    if (!value || /\s/.test(value)) return false;
    return /^https?:\/\//i.test(value) || /^[a-z0-9.-]+\.[a-z]{2,}(?:\/.*)?$/i.test(value);
  }

  function inferGroupByHost(hostname) {
    var host = String(hostname || '').toLowerCase();
    if (/(?:myseller|sycm|dmp)\.taobao\.com$/.test(host)) return 'operations';
    if (/(?:xiaohongshu\.com|rednote\.com|douyin\.com)$/.test(host)) return 'content';
    if (/(?:taobao\.com|tmall\.com|tb\.cn|1688\.com|jd\.com|jingdong\.com|jd\.hk|yiyaojd\.com|360buy\.com|3\.cn)$/.test(host)) return 'sourcing';
    return 'crossborder';
  }

  function inferNameByUrl(parsed) {
    if (!parsed) return '';
    var host = parsed.hostname.replace(/^www\./i, '');
    return host;
  }

  function monogramOf(name, domain) {
    var src = String(name || domain || '?').trim();
    return src ? src.charAt(0).toUpperCase() : '?';
  }

  /* ---------------- 平台图标快照（修复跨境平台图标在最近访问里消失的问题） ---------------- */
  function builtInIconMarkup(appId) {
    if (!appId) return '';
    var card = grid.querySelector('.desktop-app-card[data-desktop-app="' + appId + '"]');
    var icon = card ? card.querySelector('.desktop-app-icon') : null;
    if (!icon) return '';
    var img = icon.querySelector('img');
    if (img) {
      return '<img src="' + escapeHtml(img.getAttribute('src') || '') + '" alt="" aria-hidden="true" />';
    }
    var svg = icon.querySelector('svg');
    if (svg) {
      return svg.outerHTML;
    }
    return '';
  }

  /* ---------------- 自定义来源持久化 ---------------- */
  function readCustomSources() {
    try {
      var list = JSON.parse(localStorage.getItem(CUSTOM_KEY) || '[]');
      if (!Array.isArray(list)) return [];
      return list.filter(function (item) {
        return item && typeof item.url === 'string' && item.id;
      }).slice(0, CUSTOM_MAX);
    } catch (e) {
      return [];
    }
  }

  function writeCustomSources(list) {
    try {
      localStorage.setItem(CUSTOM_KEY, JSON.stringify((list || []).slice(0, CUSTOM_MAX)));
    } catch (e) {}
  }

  function renderCustomSources() {
    [].slice.call(grid.querySelectorAll('.workspace-custom-wrap')).forEach(function (node) {
      node.remove();
    });
    var items = readCustomSources();
    items.forEach(function (item) {
      var groupId = VALID_GROUPS[item.group] ? item.group : 'sourcing';
      var host = grid.querySelector('[data-group-links="' + groupId + '"]');
      if (!host) return;
      var wrap = document.createElement('div');
      wrap.className = 'workspace-custom-wrap';
      wrap.setAttribute('data-custom-source-id', item.id);

      var domain = item.domain || '';
      var note = item.note || '自定义快捷来源';
      var searchTokens = [item.name, domain, note, item.url].join(' ');
      var glyph = monogramOf(item.name, domain);

      wrap.innerHTML =
        '<button class="desktop-app-card workspace-custom-card" type="button" data-custom-url="' + escapeHtml(item.url) + '" data-custom-id="' + escapeHtml(item.id) + '" data-search="' + escapeHtml(searchTokens) + '">' +
          '<span class="desktop-app-icon custom-monogram-icon" aria-hidden="true">' + escapeHtml(glyph) + '</span>' +
          '<strong>' + escapeHtml(item.name || domain) + '</strong>' +
          '<small>' + escapeHtml(domain) + '</small>' +
          '<span class="workspace-card-arrow" aria-hidden="true"><svg width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><path d="M7 17 17 7"/><path d="M8 7h9v9"/></svg></span>' +
          '<span class="workspace-card-note">' + escapeHtml(note) + '</span>' +
        '</button>' +
        '<button class="workspace-custom-remove" type="button" data-remove-custom="' + escapeHtml(item.id) + '" title="移除此来源" aria-label="移除来源 ' + escapeHtml(item.name || domain) + '">' +
          '<svg width="13" height="13" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" aria-hidden="true"><path d="M18 6 6 18M6 6l12 12"/></svg>' +
        '</button>';
      host.appendChild(wrap);
    });
    updateFilterCounts();
    applyFilter();
  }

  function removeCustomSource(id) {
    var list = readCustomSources();
    var target = list.find(function (item) { return item.id === id; });
    if (!target) return;
    writeCustomSources(list.filter(function (item) { return item.id !== id; }));
    renderCustomSources();
    showToast('已移除来源「' + (target.name || target.domain) + '」');
  }

  /* ---------------- 最近访问 ---------------- */
  function readRecent() {
    try {
      var list = JSON.parse(localStorage.getItem(RECENT_KEY) || '[]');
      return Array.isArray(list) ? list : [];
    } catch (e) {
      return [];
    }
  }

  function writeRecent(list) {
    try {
      localStorage.setItem(RECENT_KEY, JSON.stringify((list || []).slice(0, RECENT_MAX)));
    } catch (e) {}
  }

  function timeLabel(ts) {
    var diff = Date.now() - Number(ts || 0);
    if (!ts || diff < 0) return '刚刚';
    if (diff < 60 * 1000) return '刚刚';
    if (diff < 60 * 60 * 1000) return Math.max(1, Math.round(diff / 60000)) + ' 分钟前';
    var date = new Date(ts);
    var now = new Date();
    var sameDay = date.toDateString() === now.toDateString();
    var hh = String(date.getHours()).padStart(2, '0');
    var mm = String(date.getMinutes()).padStart(2, '0');
    if (sameDay) return '今天 ' + hh + ':' + mm;
    var yesterday = new Date(now.getTime() - 86400000);
    if (date.toDateString() === yesterday.toDateString()) return '昨天';
    return (date.getMonth() + 1) + '月' + date.getDate() + '日';
  }

  function renderRecent() {
    var host = document.getElementById('railRecentList');
    if (!host) return;
    var list = readRecent().filter(function (item) {
      return item && !LOCAL_APP_IDS[item.id];
    });
    if (recentClearBtn) recentClearBtn.hidden = list.length === 0;
    if (!list.length) {
      host.innerHTML = '<p class="rail-empty">打开平台或自定义链接后会自动记录在这里。</p>';
      return;
    }
    host.innerHTML = list.map(function (item, idx) {
      var iconMarkup = '';
      if (item.appId) {
        iconMarkup = builtInIconMarkup(item.appId);
      } else if (item.id && grid.querySelector('.desktop-app-card[data-desktop-app="' + item.id + '"]')) {
        iconMarkup = builtInIconMarkup(item.id);
      }
      if (!iconMarkup) {
        iconMarkup = '<span>' + escapeHtml(monogramOf(item.name, item.domain)) + '</span>';
      }
      var domainPart = item.domain
        ? '<span class="rail-recent-domain">' + escapeHtml(item.domain) + '</span><span aria-hidden="true">·</span>'
        : '';
      return (
        '<button type="button" class="rail-recent-item" data-recent-index="' + idx + '">' +
          '<span class="rail-recent-icon" aria-hidden="true">' + iconMarkup + '</span>' +
          '<span class="rail-recent-copy">' +
            '<span class="rail-recent-name">' + escapeHtml(item.name || item.domain || '外部链接') + '</span>' +
            '<span class="rail-recent-meta">' + domainPart + '<span class="rail-recent-time">' + escapeHtml(timeLabel(item.ts)) + '</span></span>' +
          '</span>' +
        '</button>'
      );
    }).join('');
  }

  function rememberSource(entry) {
    if (!entry || !entry.key) return;
    if (entry.appId && LOCAL_APP_IDS[entry.appId]) return;
    var list = readRecent().filter(function (x) {
      var xKey = x.key || x.id || x.url;
      return xKey !== entry.key && !LOCAL_APP_IDS[x.id];
    });
    list.unshift({
      key: entry.key,
      id: entry.appId || entry.key,
      appId: entry.appId || '',
      url: entry.url || '',
      name: entry.name || entry.domain || '外部链接',
      domain: entry.domain || '',
      ts: Date.now()
    });
    writeRecent(list);
    renderRecent();
  }

  function rememberCard(card) {
    var appId = card.getAttribute('data-desktop-app') || '';
    if (appId) {
      if (LOCAL_APP_IDS[appId]) return;
      rememberSource({
        key: 'app:' + appId,
        appId: appId,
        name: text(card, 'strong') || appId,
        domain: text(card, 'small')
      });
      return;
    }
    var customUrl = card.getAttribute('data-custom-url') || '';
    if (customUrl) {
      rememberSource({
        key: 'url:' + customUrl,
        url: customUrl,
        name: text(card, 'strong') || text(card, 'small'),
        domain: text(card, 'small')
      });
    }
  }

  /* ---------------- 分类筛选 + 智能搜索 ---------------- */
  function directoryGroups() {
    return [].slice.call(grid.querySelectorAll('.workspace-group:not(.local-workspace)'));
  }

  function updateFilterCounts() {
    if (!filterPills) return;
    var total = 0;
    directoryGroups().forEach(function (group) {
      var gid = group.getAttribute('data-group-id') || '';
      var count = group.querySelectorAll('.desktop-app-card').length;
      total += count;
      var badge = filterPills.querySelector('[data-filter-count="' + gid + '"]');
      if (badge) badge.textContent = String(count);
    });
    var allBadge = filterPills.querySelector('[data-filter-count="all"]');
    if (allBadge) allBadge.textContent = String(total);
  }

  function setActiveGroup(groupId) {
    activeGroup = groupId || 'all';
    if (filterPills) {
      [].slice.call(filterPills.querySelectorAll('[data-filter-group]')).forEach(function (btn) {
        var selected = btn.getAttribute('data-filter-group') === activeGroup;
        btn.classList.toggle('is-active', selected);
        btn.setAttribute('aria-selected', selected ? 'true' : 'false');
      });
    }
    applyFilter();
  }

  function syncSearchControls() {
    var hasQuery = Boolean(search && search.value.trim());
    if (searchClear) searchClear.hidden = !hasQuery;
    if (searchKbd) searchKbd.hidden = hasQuery;
  }

  function visiblePlatformCards() {
    var list = [];
    directoryGroups().forEach(function (group) {
      if (group.classList.contains('is-empty-filtered') || group.classList.contains('is-tab-hidden')) return;
      [].slice.call(group.querySelectorAll('.desktop-app-card')).forEach(function (card) {
        var wrap = card.closest('.workspace-custom-wrap');
        if (card.classList.contains('is-filtered') || (wrap && wrap.classList.contains('is-filtered'))) return;
        list.push(card);
      });
    });
    return list;
  }

  function applyFilter() {
    syncSearchControls();
    var rawQuery = String(search && search.value || '').trim();
    var needle = rawQuery.toLowerCase();
    var totalShown = 0;
    var firstVisibleAssigned = false;

    directoryGroups().forEach(function (group) {
      var gid = group.getAttribute('data-group-id') || '';
      var tabMatches = activeGroup === 'all' || activeGroup === gid;
      var groupShown = 0;

      [].slice.call(group.querySelectorAll('.desktop-app-card')).forEach(function (card) {
        var haystack = [
          card.getAttribute('data-search') || '',
          text(card, 'strong'),
          text(card, 'small'),
          text(card, '.workspace-card-note')
        ].join(' ').toLowerCase();

        var hit = !needle || haystack.indexOf(needle) !== -1;
        var wrap = card.closest('.workspace-custom-wrap');
        if (wrap) {
          wrap.classList.toggle('is-filtered', !hit);
        } else {
          card.classList.toggle('is-filtered', !hit);
        }
        if (hit && tabMatches) {
          groupShown += 1;
          totalShown += 1;
        }
      });

      group.classList.toggle('is-tab-hidden', !tabMatches);
      group.classList.toggle('is-empty-filtered', tabMatches && groupShown === 0);

      var visible = tabMatches && groupShown > 0;
      group.classList.toggle('is-first-visible', visible && !firstVisibleAssigned);
      if (visible) firstVisibleAssigned = true;
    });

    if (filterStatus) {
      if (needle) {
        filterStatus.hidden = false;
        filterStatus.textContent = totalShown > 0 ? ('找到 ' + totalShown + ' 个来源') : '未匹配到来源';
      } else {
        filterStatus.hidden = true;
        filterStatus.textContent = '';
      }
    }

    if (emptyState) {
      var isEmpty = totalShown === 0;
      emptyState.hidden = !isEmpty;
      if (isEmpty) {
        var parsedUrl = looksLikeUrl(rawQuery) ? parseInputUrl(rawQuery) : null;
        var supportedUrl = parsedUrl && hostMatchesAllowed(parsedUrl.hostname);
        if (emptyTitle) {
          emptyTitle.textContent = rawQuery ? ('没有找到与「' + rawQuery + '」匹配的来源') : '当前分组暂无来源';
        }
        if (emptyHint) {
          emptyHint.textContent = supportedUrl
            ? '检测到这是已支持平台的链接，可以直接在内置浏览器中打开，或保存为常用来源。'
            : '可以换个平台名、域名或用途关键词试试，或切换到「全部平台」查看。';
        }
        if (emptyOpenUrl) {
          emptyOpenUrl.hidden = !supportedUrl;
          if (supportedUrl) {
            emptyOpenUrl.setAttribute('data-direct-url', parsedUrl.href);
            emptyOpenUrl.textContent = '直接打开 ' + parsedUrl.hostname.replace(/^www\./i, '');
          }
        }
      }
    }
  }

  /* ---------------- 在内置浏览器打开外部链接 ---------------- */
  function openExternalUrl(rawUrl, meta) {
    var parsed = parseInputUrl(rawUrl);
    if (!parsed) return false;
    if (!hostMatchesAllowed(parsed.hostname)) {
      showToast('仅支持已接入的电商与跨境平台官网链接');
      return false;
    }
    var href = parsed.href;
    var domain = parsed.hostname.replace(/^www\./i, '');
    rememberSource({
      key: 'url:' + href,
      url: href,
      name: (meta && meta.name) || domain,
      domain: domain
    });
    var field = document.getElementById('productUrl');
    if (field) field.value = href;
    var openBtn = document.getElementById('openProduct');
    if (openBtn) openBtn.click();
    return true;
  }

  /* ---------------- 添加来源弹窗 ---------------- */
  function setDialogError(message) {
    if (!errorBox || !urlField) return;
    if (message) {
      errorBox.textContent = message;
      errorBox.hidden = false;
      urlField.setAttribute('aria-invalid', 'true');
    } else {
      errorBox.textContent = '';
      errorBox.hidden = true;
      urlField.removeAttribute('aria-invalid');
    }
  }

  function syncSubmitLabel() {
    if (!submitBtn || !saveField) return;
    submitBtn.textContent = saveField.checked ? '保存并打开' : '立即打开';
  }

  function openDialog(options) {
    if (!dialog) return;
    options = options || {};
    lastFocusedBeforeDialog = document.activeElement;
    dialog.hidden = false;
    dialog.classList.add('is-open');
    dialog.setAttribute('aria-hidden', 'false');
    setDialogError('');

    if (urlField) urlField.value = options.url || '';
    if (nameField) nameField.value = options.name || '';
    if (noteField) noteField.value = options.note || '';
    if (groupField && options.group && VALID_GROUPS[options.group]) {
      groupField.value = options.group;
    } else if (groupField && activeGroup !== 'all' && VALID_GROUPS[activeGroup]) {
      groupField.value = activeGroup;
    }
    if (saveField) saveField.checked = true;
    syncSubmitLabel();
    if (urlField) {
      setTimeout(function () { urlField.focus(); }, 20);
    }
  }

  function closeDialog() {
    if (!dialog) return;
    dialog.classList.remove('is-open');
    dialog.setAttribute('aria-hidden', 'true');
    dialog.hidden = true;
    setDialogError('');
    if (lastFocusedBeforeDialog && typeof lastFocusedBeforeDialog.focus === 'function') {
      try { lastFocusedBeforeDialog.focus(); } catch (e) {}
    }
    lastFocusedBeforeDialog = null;
  }

  function handleFormSubmit() {
    var raw = urlField ? urlField.value.trim() : '';
    if (!raw) {
      setDialogError('请输入平台官网、店铺或商品链接。');
      if (urlField) urlField.focus();
      return;
    }
    var parsed = parseInputUrl(raw);
    if (!parsed) {
      setDialogError('链接格式不正确，请输入完整网址或域名（例如 item.taobao.com 或 amazon.co.jp）。');
      if (urlField) urlField.focus();
      return;
    }
    if (!hostMatchesAllowed(parsed.hostname)) {
      setDialogError('当前内置浏览器仅支持淘宝/天猫、1688、京东、小红书、抖音及已接入的跨境平台链接。');
      if (urlField) urlField.focus();
      return;
    }

    var domain = parsed.hostname.replace(/^www\./i, '');
    var label = (nameField && nameField.value.trim()) || inferNameByUrl(parsed);
    var note = (noteField && noteField.value.trim()) || '自定义快捷来源';
    var group = (groupField && VALID_GROUPS[groupField.value]) ? groupField.value : inferGroupByHost(parsed.hostname);
    var shouldSave = !saveField || saveField.checked;

    if (shouldSave) {
      var list = readCustomSources();
      var existsIndex = list.findIndex(function (item) { return item.url === parsed.href; });
      var record = {
        id: existsIndex >= 0 ? list[existsIndex].id : ('custom-' + Date.now() + '-' + Math.random().toString(36).slice(2, 6)),
        url: parsed.href,
        name: label,
        domain: domain,
        note: note,
        group: group
      };
      if (existsIndex >= 0) {
        list[existsIndex] = record;
      } else {
        list.unshift(record);
      }
      writeCustomSources(list);
      renderCustomSources();
    }

    closeDialog();
    openExternalUrl(parsed.href, { name: label });
  }

  /* ---------------- 最近采集报告（读取真实本地任务） ---------------- */
  function conciseJobTitle(job) {
    var productTitle = job && job.result && job.result.product && job.result.product.title;
    if (productTitle) return String(productTitle).trim();
    try {
      var parsed = new URL(String(job && job.url || ''));
      var path = parsed.pathname === '/' ? '' : parsed.pathname;
      return parsed.hostname.replace(/^www\./i, '') + path;
    } catch (e) {
      return String((job && (job.title || job.url)) || '商品分析任务');
    }
  }

  function statusLabel(status) {
    var map = {
      ready: '已完成',
      partial: '部分完成',
      running: '采集中',
      queued: '排队中',
      failed: '采集失败',
      needs_login: '需登录'
    };
    return map[String(status || '').toLowerCase()] || '已记录';
  }

  function loadRecentJobs() {
    var host = document.getElementById('railJobsList');
    if (!host || typeof fetch !== 'function') return;
    fetch('/api/commerce-analysis/jobs?limit=4', { credentials: 'same-origin' })
      .then(function (resp) { return resp.ok ? resp.json() : null; })
      .then(function (data) {
        var items = data && Array.isArray(data.items) ? data.items.slice(0, 4) : [];
        if (!items.length) {
          host.innerHTML = '<p class="rail-empty">打开商品详情页并点击「开始分析」，报告将显示在此处便于随时回看。</p>';
          return;
        }
        host.innerHTML = items.map(function (job) {
          var status = String(job.status || 'unknown').toLowerCase();
          var ts = job.updated_at || job.created_at;
          var time = ts ? timeLabel(new Date(ts).getTime()) : '';
          var title = conciseJobTitle(job);
          var meta = statusLabel(status) + (time ? (' · ' + time) : '');
          return (
            '<button type="button" class="rail-job-item" data-rail-job-id="' + escapeHtml(job.id) + '">' +
              '<span class="rail-job-dot ' + escapeHtml(status) + '" aria-hidden="true"></span>' +
              '<span class="rail-job-copy">' +
                '<span class="rail-job-title">' + escapeHtml(title) + '</span>' +
                '<span class="rail-job-meta">' + escapeHtml(meta) + '</span>' +
              '</span>' +
            '</button>'
          );
        }).join('');
      })
      .catch(function () {});
  }

  /* ---------------- 事件绑定 ---------------- */
  if (search) {
    search.addEventListener('input', applyFilter);
    search.addEventListener('keydown', function (event) {
      if (event.key === 'Escape') {
        search.value = '';
        applyFilter();
        search.blur();
        return;
      }
      if (event.key === 'Enter' && !event.isComposing) {
        var raw = search.value.trim();
        if (!raw) return;
        if (looksLikeUrl(raw)) {
          var parsed = parseInputUrl(raw);
          if (parsed && hostMatchesAllowed(parsed.hostname)) {
            event.preventDefault();
            openExternalUrl(parsed.href);
            return;
          }
        }
        var visible = visiblePlatformCards();
        if (visible.length === 1) {
          event.preventDefault();
          visible[0].click();
        }
      }
    });
  }

  if (searchClear) {
    searchClear.addEventListener('click', function () {
      if (!search) return;
      search.value = '';
      applyFilter();
      search.focus();
    });
  }

  if (filterPills) {
    filterPills.addEventListener('click', function (event) {
      var pill = event.target && event.target.closest ? event.target.closest('[data-filter-group]') : null;
      if (!pill) return;
      setActiveGroup(pill.getAttribute('data-filter-group'));
    });
    filterPills.addEventListener('keydown', function (event) {
      if (event.key !== 'ArrowLeft' && event.key !== 'ArrowRight') return;
      var pills = [].slice.call(filterPills.querySelectorAll('[data-filter-group]'));
      var idx = pills.indexOf(document.activeElement);
      if (idx < 0) return;
      event.preventDefault();
      var next = pills[(idx + (event.key === 'ArrowRight' ? 1 : -1) + pills.length) % pills.length];
      next.focus();
      setActiveGroup(next.getAttribute('data-filter-group'));
    });
  }

  if (emptyReset) {
    emptyReset.addEventListener('click', function () {
      if (search) search.value = '';
      setActiveGroup('all');
      if (search) search.focus();
    });
  }
  if (emptyOpenUrl) {
    emptyOpenUrl.addEventListener('click', function () {
      var targetUrl = emptyOpenUrl.getAttribute('data-direct-url') || '';
      if (targetUrl) openExternalUrl(targetUrl);
    });
  }
  if (emptyAdd) {
    emptyAdd.addEventListener('click', function () {
      var q = search ? search.value.trim() : '';
      openDialog({ url: looksLikeUrl(q) ? q : '', name: looksLikeUrl(q) ? '' : q });
    });
  }

  document.addEventListener('keydown', function (event) {
    var tag = (document.activeElement && document.activeElement.tagName) || '';
    var typing = /^(INPUT|TEXTAREA|SELECT)$/.test(tag);
    if (event.key === '/' && !typing && !(dialog && dialog.classList.contains('is-open'))) {
      var home = document.getElementById('analysisDesktop');
      if (home && !home.hidden && search) {
        event.preventDefault();
        search.focus();
      }
    }
    if (event.key === 'Escape' && dialog && dialog.classList.contains('is-open')) {
      event.preventDefault();
      closeDialog();
    }
  });

  // 事件代理：记录平台点击、处理自定义来源与删除、处理最近访问与最近采集报告
  grid.addEventListener('click', function (event) {
    var removeBtn = event.target && event.target.closest ? event.target.closest('[data-remove-custom]') : null;
    if (removeBtn) {
      event.preventDefault();
      event.stopPropagation();
      removeCustomSource(removeBtn.getAttribute('data-remove-custom'));
      return;
    }

    var addSourceBtn = event.target && event.target.closest ? event.target.closest('[data-add-source]') : null;
    if (addSourceBtn) {
      event.preventDefault();
      var presetGroup = addSourceBtn.getAttribute('data-add-source');
      openDialog({ group: VALID_GROUPS[presetGroup] ? presetGroup : undefined });
      return;
    }

    var customCard = event.target && event.target.closest ? event.target.closest('[data-custom-url]') : null;
    if (customCard && grid.contains(customCard)) {
      event.preventDefault();
      openExternalUrl(customCard.getAttribute('data-custom-url'), { name: text(customCard, 'strong') });
      return;
    }

    var card = event.target && event.target.closest ? event.target.closest('.desktop-app-card') : null;
    if (card && grid.contains(card)) {
      rememberCard(card);
      return;
    }

    var recentBtn = event.target && event.target.closest ? event.target.closest('[data-recent-index]') : null;
    if (recentBtn) {
      var list = readRecent().filter(function (item) { return item && !LOCAL_APP_IDS[item.id]; });
      var entry = list[Number(recentBtn.getAttribute('data-recent-index'))];
      if (!entry) return;
      var appId = entry.appId || entry.id;
      var builtIn = appId ? grid.querySelector('.desktop-app-card[data-desktop-app="' + appId + '"]') : null;
      if (builtIn) {
        builtIn.click();
      } else if (entry.url) {
        openExternalUrl(entry.url, { name: entry.name });
      }
      return;
    }

    var jobBtn = event.target && event.target.closest ? event.target.closest('[data-rail-job-id]') : null;
    if (jobBtn) {
      var jobId = jobBtn.getAttribute('data-rail-job-id');
      if (jobId) {
        window.postMessage({ type: 'task-open-report', jobId: jobId }, window.location.origin || '*');
      }
    }
  });

  if (recentClearBtn) {
    recentClearBtn.addEventListener('click', function () {
      writeRecent([]);
      renderRecent();
      showToast('已清空最近访问记录');
    });
  }

  if (jobsAllBtn) {
    jobsAllBtn.addEventListener('click', function () {
      var tasksCard = grid.querySelector('.desktop-app-card[data-desktop-app="tasks"]');
      if (tasksCard) tasksCard.click();
    });
  }

  var addLink = document.getElementById('desktopAddLink');
  if (addLink) addLink.addEventListener('click', function () { openDialog(); });

  if (urlField) {
    urlField.addEventListener('input', function () {
      if (errorBox && !errorBox.hidden) setDialogError('');
      var parsed = parseInputUrl(urlField.value);
      if (parsed && hostMatchesAllowed(parsed.hostname) && groupField) {
        groupField.value = inferGroupByHost(parsed.hostname);
      }
    });
  }
  if (saveField) saveField.addEventListener('change', syncSubmitLabel);

  if (dialog) {
    dialog.addEventListener('click', function (event) {
      if (event.target && event.target.closest && event.target.closest('[data-add-close]')) {
        closeDialog();
      }
    });
  }
  if (form) {
    form.addEventListener('submit', function (event) {
      event.preventDefault();
      handleFormSubmit();
    });
  }

  // 当首页从隐藏切换回可见时刷新采集任务列表
  var desktopEl = document.getElementById('analysisDesktop');
  if (desktopEl && typeof MutationObserver === 'function') {
    var obs = new MutationObserver(function () {
      if (!desktopEl.hidden) {
        renderRecent();
        loadRecentJobs();
      }
    });
    obs.observe(desktopEl, { attributes: true, attributeFilter: ['hidden'] });
  }

  renderCustomSources();
  renderRecent();
  loadRecentJobs();
})();
