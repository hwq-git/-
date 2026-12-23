/**
 * 废品行情通 - 主应用逻辑
 * 4 Tab：行情 | 记账 | 趋势 | 我的
 */
const App = (() => {
  let currentFilter = '';
  let currentSearch = '';
  let currentTrendDays = 30;
  let ledgerType = 'buy';
  let allCategories = [];
  let favoriteIds = new Set();
  let editingLedgerId = null;   // 正在编辑的记账记录ID
  let editingPriceId = null;    // 正在编辑的价格记录ID

  // ===== 初始化 =====
  async function init() {
    const loadingEl = document.getElementById('status-bar');
    function progress(msg) {
      console.log('[App]', msg);
      if (loadingEl) loadingEl.innerHTML = '<span class="status-dot"></span><span>' + msg + '</span>';
    }

    try {
      progress('初始化数据库...');
      await DB.init();

      progress('加载种子数据...');
      await initSeedData();

      // 立即从远程JSON加载最新行情（非阻塞，静默更新）
      Crawler.fetchRemotePrices().then(result => {
        if (result.success) {
          console.log('[App] 远程数据已加载:', result.count, '条');
          renderMarket();
        }
      }).catch(e => console.warn('[App] 远程数据加载失败:', e));

      progress('加载收藏...');
      await loadFavorites();

      progress('渲染行情...');
      await renderMarket();
      await renderMarketEvents();
      await renderUpstreamReference();

      progress('渲染记账...');
      await renderLedger();

      progress('初始化趋势图...');
      await initTrendControls();

      progress('加载设置...');
      await renderSettings();

      await Crawler.restoreStatusBar();
      await Crawler.startScheduler();

      // 检查是否需要刷新数据（非阻塞）
      setTimeout(async () => {
        try {
          const lastCrawl = await DB.getSetting('last_crawl_at', null);
          if (lastCrawl) {
            const elapsed = Date.now() - new Date(lastCrawl).getTime();
            if (elapsed > 2 * 3600 * 1000) {
              const enabled = await DB.getSetting('crawler_enabled', true);
              if (enabled) {
                console.log('[App] 数据较旧，自动触发爬取');
                Crawler.runCrawl(false);
              }
            }
          }
        } catch (e) { console.warn('[App] 爬取检查失败:', e); }
      }, 1000);

      registerSW();
      await fillCategorySelects();
      console.log('[App] 初始化完成');
    } catch (e) {
      console.error('[App] 初始化失败:', e);
      if (loadingEl) loadingEl.innerHTML = '<span class="status-dot failed"></span><span>加载失败，请刷新页面</span>';
      showToast('❌ 初始化失败: ' + e.message);
    }
  }

  // ===== 注册 Service Worker =====
  function registerSW() {
    if ('serviceWorker' in navigator) {
      navigator.serviceWorker.register('./sw.js')
        .then(reg => console.log('[SW] 注册成功'))
        .catch(err => console.warn('[SW] 注册失败:', err));
    }
  }

  // ===== 加载收藏 =====
  async function loadFavorites() {
    const favs = await DB.getAll('favorites');
    favoriteIds = new Set(favs.map(f => f.id));
  }

  // ===== Tab 切换 =====
  function switchTab(tabName) {
    document.querySelectorAll('.nav-btn').forEach(btn => {
      btn.classList.toggle('active', btn.dataset.tab === tabName);
    });
    document.querySelectorAll('.tab-content').forEach(content => {
      content.classList.toggle('active', content.id === `tab-${tabName}`);
    });
    if (tabName === 'trends') {
      setTimeout(renderTrendChart, 100);
    }
    if (tabName === 'settings') {
      renderCrawlerStatus();
      renderUserPrices();
    }
  }

  // ===== 行情页 =====
  async function renderMarket() {
    const listEl = document.getElementById('price-list');
    if (!listEl) return;

    const categories = await DB.getAll('categories');
    const subCategories = categories
      .filter(c => c.parent_id)
      .filter(c => !currentFilter || c.parent_id === currentFilter)
      .filter(c => !currentSearch || c.name.includes(currentSearch))
      .sort((a, b) => (a.sort_order || 0) - (b.sort_order || 0));

    subCategories.sort((a, b) => {
      const aFav = favoriteIds.has(a.id) ? 0 : 1;
      const bFav = favoriteIds.has(b.id) ? 0 : 1;
      if (aFav !== bFav) return aFav - bFav;
      return (a.sort_order || 0) - (b.sort_order || 0);
    });

    allCategories = categories;

    if (subCategories.length === 0) {
      listEl.innerHTML = '<div class="empty-state"><div class="icon">🔍</div><div class="text">未找到相关品类</div></div>';
      return;
    }

    const regionCode = await DB.getSetting('current_region', 'default');
    const viewRegion = await DB.getSetting('market_view_region', '');
    const regional = await loadRegionalPrices();
    await renderRegionSelect(viewRegion);
    const cards = [];

    for (const cat of subCategories) {
      let latest = await DB.getLatestPrice(cat.id, regionCode);

      // P0: 选中地区且有该品类真实地区报价时，用地区真实价替代全国基准/系数估算
      const regionList = (regional && regional.by_category && regional.by_category[cat.id])
        ? (regional.by_category[cat.id].regions || []) : [];
      const regionEntry = (viewRegion && regionList.length)
        ? (regionList.find(r => r.region === viewRegion) || null) : null;
      if (!latest && regionEntry) {
        latest = {
          category_id: cat.id,
          buy_price: regionEntry.buy_price,
          sell_price: regionEntry.sell_price,
          source: 'crawler',
          source_detail: `${regionEntry.region} · 现货基准 · ${regionEntry.sample_count}样本`,
          recorded_at: regionEntry.date ? `${regionEntry.date}T12:00:00.000Z` : new Date().toISOString(),
        };
      }
      if (!latest) continue;
      if (regionEntry) {
        latest = {
          ...latest,
          buy_price: regionEntry.buy_price,
          sell_price: regionEntry.sell_price,
          source: 'crawler',
          source_detail: `${regionEntry.region} · 现货基准 · ${regionEntry.sample_count}样本`,
          recorded_at: regionEntry.date ? `${regionEntry.date}T12:00:00.000Z` : latest.recorded_at,
          region_estimate: false,
          source_type: 'market',
        };
      }
      const usingRegion = !!regionEntry;

      const history = await DB.getPriceHistory(cat.id, 7, regionCode);
      const prevPrice = (!usingRegion && history.length >= 2) ? history[history.length - 2] : null;
      const change = prevPrice ? ((latest.buy_price + latest.sell_price) / 2) - ((prevPrice.buy_price + prevPrice.sell_price) / 2) : 0;
      const changePercent = prevPrice ? (change / ((prevPrice.buy_price + prevPrice.sell_price) / 2) * 100) : 0;

      const changeClass = usingRegion ? 'flat' : (change > 0 ? 'up' : change < 0 ? 'down' : 'flat');
      const changeIcon = change > 0 ? '↑' : change < 0 ? '↓' : '→';
      const changeText = usingRegion ? '地区实时' : (change === 0 ? '持平' : `${changeIcon} ${Math.abs(change).toFixed(0)} (${Math.abs(changePercent).toFixed(1)}%)`);

      // ✅ 增强：显示具体数据来源
      const sourceMap = {
        crawler: { tag: '🕷️', label: latest.source_detail || '爬虫', class: 'crawler' },
        simulated: { tag: '📊', label: latest.source_detail || '模拟', class: 'simulated' },
        user: { tag: '✏️', label: '我记的', class: 'user' },
        share: { tag: '👥', label: '分享', class: 'share' },
        seed: { tag: '📦', label: '参考', class: 'seed' },
      };
      const src = usingRegion
        ? { tag: '📍', label: latest.source_detail, class: 'crawler' }
        : (sourceMap[latest.source] || sourceMap.seed);

      // P1: 模拟/推导/系数估算必须有醒目标记，避免被当成真实成交价
      const isSimulated = latest.source === 'simulated' || latest.source_type === 'simulated';
      const isDerived = latest.source_type === 'derived';
      const isEstimate = latest.region_estimate === true;
      const dataBadge = isSimulated
        ? '<span class="sim-badge" title="模拟参考价，非真实行情">模拟</span>'
        : isDerived
          ? '<span class="sim-badge" title="由其它品类价格推导，仅供参考">推导</span>'
          : '';
      const estBadge = isEstimate
        ? '<span class="est-badge" title="按地区系数估算，非当地真实成交价；录入本地成交价更准">估算</span>'
        : '';
      const regionsBtn = regionList.length > 0
        ? `<button class="region-count-btn" onclick="event.stopPropagation(); App.showRegionalPrices('${cat.id}')" title="查看该品类各地区真实报价">📍 ${regionList.length} 个地区</button>`
        : '';

      const isFav = favoriteIds.has(cat.id);
      const timeAgo = getTimeAgo(latest.recorded_at);
      const isTonUnit = cat.unit === '元/吨';

      const buyPriceHtml = isTonUnit
        ? `<div class="price-value ${changeClass}">${latest.buy_price.toLocaleString()}<span class="price-unit-ton">元/吨</span></div>
           <div class="price-kg">≈ ${(latest.buy_price / 1000).toFixed(2)} 元/kg</div>`
        : `<div class="price-value ${changeClass}">${latest.buy_price.toLocaleString()}<span class="price-unit-ton">${cat.unit}</span></div>`;

      const sellPriceHtml = isTonUnit
        ? `<div class="price-value ${changeClass}">${latest.sell_price.toLocaleString()}<span class="price-unit-ton">元/吨</span></div>
           <div class="price-kg">≈ ${(latest.sell_price / 1000).toFixed(2)} 元/kg</div>`
        : `<div class="price-value ${changeClass}">${latest.sell_price.toLocaleString()}<span class="price-unit-ton">${cat.unit}</span></div>`;

      cards.push(`
        <div class="price-card ${isFav ? 'favorited' : ''}" onclick="App.showPriceDetail('${cat.id}')">
          <div class="price-card-header">
            <div class="price-card-name">
              <span class="cat-icon">${cat.icon || '📋'}</span>
              <span>${cat.name}</span>
              ${dataBadge}${estBadge}${regionsBtn}
            </div>
            <button class="fav-btn ${isFav ? 'active' : ''}" onclick="event.stopPropagation(); App.toggleFavorite('${cat.id}')">
              ${isFav ? '⭐' : '☆'}
            </button>
          </div>
          <div class="price-card-prices">
            <div class="price-item">
              <div class="price-label">收购价</div>
              ${buyPriceHtml}
            </div>
            <div class="price-item">
              <div class="price-label">卖出价</div>
              ${sellPriceHtml}
            </div>
          </div>
          <div class="price-card-footer">
            <span class="price-change ${changeClass}">${changeText}</span>
            <span class="source-tag ${src.class}">${src.tag} ${src.label} · ${timeAgo}</span>
          </div>
        </div>
      `);
    }

    if (cards.length === 0) {
      listEl.innerHTML = '<div class="empty-state"><div class="icon">📭</div><div class="text">暂无价格数据</div></div>';
      return;
    }

    listEl.innerHTML = cards.join('');
  }

  // ===== P0: 地区报价（曲合网真实地区基准） =====
  let regionalPricesCache = null;

  async function loadRegionalPrices(force = false) {
    if (regionalPricesCache && !force) return regionalPricesCache;
    try {
      const resp = await fetch('./data/regional-prices.json', { cache: 'no-store' });
      if (resp.ok) regionalPricesCache = await resp.json();
    } catch (e) { /* 地区数据缺失时降级为全国基准 */ }
    return regionalPricesCache;
  }

  async function renderRegionSelect(selected) {
    const sel = document.getElementById('region-view-select');
    if (!sel) return;
    const data = await loadRegionalPrices();
    const byRegion = (data && data.by_region) || {};
    const cur = selected || '';
    const opts = ['<option value="">全国基准（估算）</option>'];
    Object.keys(byRegion).forEach(r => {
      const n = (byRegion[r] || []).length;
      opts.push(`<option value="${escapeHtml(r)}"${r === cur ? ' selected' : ''}>${escapeHtml(r)}（${n} 类）</option>`);
    });
    sel.innerHTML = opts.join('');
    sel.value = (cur && byRegion[cur]) ? cur : '';
  }

  async function setViewRegion(region) {
    await DB.setSetting('market_view_region', region || '');
    await renderMarket();
    showToast(region ? `📍 已切换到 ${region} 地区报价` : '📍 已切换回全国基准');
  }

  async function showRegionalPrices(catId) {
    const data = await loadRegionalPrices();
    const cat = data && data.by_category && data.by_category[catId];
    if (!cat || !cat.regions || cat.regions.length === 0) {
      showToast('该品类暂无地区报价');
      return;
    }
    const titleEl = document.getElementById('regions-modal-title');
    const bodyEl = document.getElementById('regions-modal-body');
    if (!titleEl || !bodyEl) return;
    titleEl.textContent = `📍 ${cat.name} · 各地区报价`;
    const rows = cat.regions.map(r => `
      <div class="region-row" onclick="App.pickRegion('${escapeHtml(r.region)}')">
        <div class="region-name">${escapeHtml(r.region)}</div>
        <div class="region-prices">
          <span>收 ¥${Number(r.buy_price).toLocaleString()}</span>
          <span>卖 ¥${Number(r.sell_price).toLocaleString()}</span>
        </div>
        <div class="region-meta">${r.sample_count} 样本 · ${escapeHtml(r.date || '')}</div>
      </div>`).join('');
    bodyEl.innerHTML = `
      <div class="region-note">近 ${(data.meta && data.meta.max_age_days) || 7} 天真实报价中位数（曲合网废金属现货基准，非回收站收购价）。点击地区可切换查看。</div>
      ${rows}`;
    document.getElementById('modal-regions').classList.remove('hidden');
  }

  async function pickRegion(region) {
    closeModal('modal-regions');
    await setViewRegion(region);
  }

  // ===== P1: 上游原料参考（真实原料/成品纸价，非废料回收价） =====
  async function renderUpstreamReference() {
    const el = document.getElementById('upstream-reference-card');
    if (!el) return;
    try {
      const resp = await fetch('./data/scraped-prices.json', { cache: 'no-store' });
      if (!resp.ok) { el.style.display = 'none'; return; }
      const d = await resp.json();
      const items = d.upstream_reference || [];
      if (!items.length) { el.style.display = 'none'; return; }

      const esc = escapeHtml;
      const groups = {};
      items.forEach(it => {
        const cid = it.category_id || 'other';
        (groups[cid] = groups[cid] || []).push(it);
      });
      const cardsHtml = Object.keys(groups).map(cid => {
        const list = groups[cid];
        const seen = new Set();
        const uniq = [];
        for (const it of list) {
          const key = it.name || '';
          if (seen.has(key)) continue;
          seen.add(key);
          uniq.push(it);
        }
        const shown = uniq.slice(0, 4);
        const rows = shown.map(it => `
          <div class="upstream-row">
            <span class="upstream-name" title="${esc(it.name || '')}">${esc(it.name || '')}</span>
            <span class="upstream-region">${esc(it.region || '')}</span>
            <span class="upstream-price">¥${Number(it.price || 0).toLocaleString()}</span>
          </div>`).join('');
        const catName = (allCategories.find(c => c.id === cid) || {}).name || cid;
        return `<div class="upstream-group">
          <div class="upstream-cat">${esc(catName)}</div>
          ${rows}
          ${uniq.length > 4 ? `<div class="upstream-more">还有 ${uniq.length - 4} 条报价</div>` : ''}
        </div>`;
      }).join('');

      el.style.cssText = 'display:block;margin:0 12px 12px;padding:12px;background:#fff;border-radius:12px;box-shadow:0 1px 3px rgba(0,0,0,.08);';
      el.innerHTML = `
        <div style="display:flex;justify-content:space-between;align-items:center;margin-bottom:4px;">
          <strong style="font-size:15px;">🧪 上游原料参考</strong>
          <span style="font-size:12px;color:#888;">${items.length} 条 · 非废料价</span>
        </div>
        <div class="upstream-note">原生塑料粒子、化工原料、成品纸等上游出厂价（元/吨），仅作走势参考，不代表废品回收价。</div>
        <div class="upstream-grid">${cardsHtml}</div>`;
    } catch (e) {
      el.style.display = 'none';
    }
  }

  // 搜索 & 筛选
  // ===== M1: 行情动态（ZZ91 公开元数据，只显示涨跌方向，不含价格数字） =====
  async function renderMarketEvents() {
    const el = document.getElementById('market-events-card');
    if (!el) return;
    try {
      const resp = await fetch('./data/market-events.json', { cache: 'no-store' });
      if (!resp.ok) { el.style.display = 'none'; return; }
      const d = await resp.json();
      const m = d.meta || {}, s = d.summary || {};
      const ups = (s.top_up || []).slice(0, 5);
      const downs = (s.top_down || []).slice(0, 5);
      if (!m.events) { el.style.display = 'none'; return; }

      const esc = (v) => String(v == null ? '' : v).replace(/[&<>"']/g,
        c => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));
      const badge = (bg, color, text) =>
        `<span style="display:inline-block;padding:3px 9px;border-radius:10px;font-size:12px;font-weight:600;background:${bg};color:${color};">${text}</span>`;
      const row = (e, isUp) => {
        // 中国市场习惯：涨红跌绿
        const color = isUp ? '#d93025' : '#188038';
        const name = esc(e.label || e.title || '未知品名');
        return `<div style="display:flex;align-items:center;gap:6px;padding:5px 0;border-bottom:1px solid #f1f3f4;font-size:13px;line-height:1.4;">
          <span style="color:${color};font-weight:700;min-width:14px;">${isUp ? '▲' : '▼'}</span>
          <span style="flex:1;min-width:0;overflow:hidden;text-overflow:ellipsis;white-space:nowrap;" title="${name} · ${esc(e.category_name || '')}">${name}</span>
          <span style="color:#888;font-size:12px;white-space:nowrap;">${esc(e.area || '未标注')}</span>
          <span style="color:${color};font-weight:700;white-space:nowrap;min-width:58px;text-align:right;">${esc(e.qushi_lv || '')}</span>
        </div>`;
      };
      const block = (title, items, isUp) =>
        `<div style="flex:1;min-width:160px;">
           <div style="font-size:12px;font-weight:600;color:${isUp ? '#d93025' : '#188038'};margin-bottom:2px;">${title}</div>
           ${items.length ? items.map(e => row(e, isUp)).join('') : '<div style="font-size:12px;color:#aaa;padding:6px 0;">暂无</div>'}
         </div>`;

      el.style.cssText = 'display:block;margin:0 12px 12px;padding:12px;background:#fff;border-radius:12px;box-shadow:0 1px 3px rgba(0,0,0,.08);';
      el.innerHTML = `
        <div style="display:flex;justify-content:space-between;align-items:center;margin-bottom:8px;">
          <strong style="font-size:15px;">📡 今日行情动态</strong>
          <span style="font-size:12px;color:#888;">${esc(m.latest_postdate || '')} · ${m.events || 0} 条</span>
        </div>
        <div style="display:flex;gap:6px;flex-wrap:wrap;align-items:center;margin-bottom:8px;">
          ${badge('#fce8e6', '#d93025', `涨 ${m.up || 0}`)}
          ${badge('#e6f4ea', '#188038', `跌 ${m.down || 0}`)}
          ${badge('#f1f3f4', '#5f6368', `平 ${m.same || 0}`)}
          <span style="font-size:12px;color:#888;margin-left:2px;">覆盖 ${m.geo_regions || 0} 个地区${m.brand_or_other_areas ? ' · ' + m.brand_or_other_areas + ' 个厂牌报价' : ''}</span>
        </div>
        <div style="display:flex;gap:12px;flex-wrap:wrap;">
          ${block('▲ 涨幅榜', ups, true)}
          ${block('▼ 跌幅榜', downs, false)}
        </div>
        <div style="font-size:11px;color:#999;line-height:1.5;margin-top:8px;">
          ℹ️ ${esc(m.notice || '数据来自 ZZ91 公开报价元数据，价格对非会员锁闭，此处仅显示涨跌方向。')}右侧标注为地区或厂牌名。
        </div>`;
    } catch (e) {
      console.warn('[App] 行情动态加载失败:', e);
      el.style.display = 'none';
    }
  }

  function filterCategories(value) {
    currentSearch = value.trim();
    renderMarket();
  }

  function setFilter(parentId) {
    currentFilter = parentId;
    document.querySelectorAll('.chip').forEach(chip => {
      chip.classList.toggle('active', chip.dataset.parent === parentId);
    });
    renderMarket();
  }

  // 收藏
  async function toggleFavorite(categoryId) {
    if (favoriteIds.has(categoryId)) {
      favoriteIds.delete(categoryId);
      await DB.deleteItem('favorites', categoryId);
      showToast('已取消收藏');
    } else {
      favoriteIds.add(categoryId);
      await DB.put('favorites', { id: categoryId, created_at: new Date().toISOString() });
      showToast('⭐ 已收藏');
    }
    await renderMarket();
  }

  // 价格详情
  async function showPriceDetail(categoryId) {
    await showPriceModal(categoryId);
  }

  // ===== 记账页 =====
  async function renderLedger() {
    const listEl = document.getElementById('ledger-list');
    const summaryEl = document.getElementById('summary-cards');
    if (!listEl) return;

    const records = await DB.getAll('ledger');
    records.sort((a, b) => new Date(b.recorded_at) - new Date(a.recorded_at));

    const now = new Date();
    const monthStart = new Date(now.getFullYear(), now.getMonth(), 1);
    let monthBuy = 0, monthSell = 0;
    let totalBuy = 0, totalSell = 0;

    for (const r of records) {
      const total = r.total || (r.weight * r.unit_price);
      if (r.type === 'buy') {
        totalBuy += total;
        if (new Date(r.recorded_at) >= monthStart) monthBuy += total;
      } else {
        totalSell += total;
        if (new Date(r.recorded_at) >= monthStart) monthSell += total;
      }
    }

    const monthProfit = monthSell - monthBuy;
    const totalProfit = totalSell - totalBuy;

    summaryEl.innerHTML = `
      <div class="summary-card">
        <div class="label">本月支出</div>
        <div class="value expense">¥${monthBuy.toLocaleString()}</div>
      </div>
      <div class="summary-card">
        <div class="label">本月收入</div>
        <div class="value income">¥${monthSell.toLocaleString()}</div>
      </div>
      <div class="summary-card">
        <div class="label">本月盈亏</div>
        <div class="value ${monthProfit >= 0 ? 'income' : 'expense'}">${monthProfit >= 0 ? '+' : ''}¥${monthProfit.toLocaleString()}</div>
      </div>
      <div class="summary-card">
        <div class="label">总盈亏</div>
        <div class="value ${totalProfit >= 0 ? 'income' : 'expense'}">${totalProfit >= 0 ? '+' : ''}¥${totalProfit.toLocaleString()}</div>
      </div>
    `;

    if (records.length === 0) {
      listEl.innerHTML = '<div class="empty-state"><div class="icon">📋</div><div class="text">暂无记录<br>点击"新建记录"开始记账</div></div>';
      return;
    }

    const items = [];
    for (const r of records.slice(0, 50)) {
      const cat = allCategories.find(c => c.id === r.category_id) || CATEGORIES.find(c => c.id === r.category_id);
      const catName = cat ? cat.name : '未知';
      const catIcon = cat ? (cat.icon || '📋') : '📋';
      const total = r.total || (r.weight * r.unit_price);
      const typeIcon = r.type === 'buy' ? '📥' : '📤';
      const typeLabel = r.type === 'buy' ? '收货' : '卖货';
      const time = new Date(r.recorded_at).toLocaleString('zh-CN', { month: 'short', day: 'numeric', hour: '2-digit', minute: '2-digit' });
      const isTon = cat?.unit === '元/吨';
      const unitDisplay = cat?.unit?.replace('元/', '') || 'kg';
      const kgPrice = isTon && r.unit_price ? (r.unit_price / 1000).toFixed(2) : null;

      items.push(`
        <div class="ledger-item">
          <div class="type-icon ${r.type}">${typeIcon}</div>
          <div class="info">
            <div class="title">${catIcon} ${catName} · ${typeLabel}</div>
            <div class="sub">${r.weight}${unitDisplay} × ¥${r.unit_price?.toLocaleString() || 0}/吨${kgPrice ? ` <span class="kg-price">(≈ ${kgPrice} 元/kg)</span>` : ''}${r.counterparty ? ' · ' + r.counterparty : ''} · ${time}</div>
          </div>
          <div class="amount ${r.type}">${r.type === 'buy' ? '-' : '+'}¥${total.toLocaleString()}</div>
          <div class="item-actions">
            <button class="icon-btn-sm edit-btn" onclick="event.stopPropagation(); App.editLedger('${r.id}')" title="编辑">✏️</button>
            <button class="icon-btn-sm del-btn" onclick="event.stopPropagation(); App.deleteLedger('${r.id}')" title="删除">🗑️</button>
          </div>
        </div>
      `);
    }

    listEl.innerHTML = items.join('');
  }

  // ===== 趋势页 =====
  async function initTrendControls() {
    const select1 = document.getElementById('trend-category');
    const select2 = document.getElementById('trend-category2');

    if (!select1) return;

    const categories = CATEGORIES;
    const options = categories.map(c => `<option value="${c.id}">${c.icon} ${c.name}</option>`).join('');

    select1.innerHTML = options;
    select2.innerHTML = '<option value="">不对比</option>' + options;

    if (categories.length > 0) {
      select1.value = categories[0].id;
    }

    await renderTrendChart();
  }

  async function renderTrendChart() {
    const catId = document.getElementById('trend-category')?.value;
    const catId2 = document.getElementById('trend-category2')?.value;
    if (!catId) return;
    Charts.render(catId, currentTrendDays, catId2 || null);
  }

  function setTrendPeriod(days) {
    currentTrendDays = days;
    document.querySelectorAll('.period-btn').forEach(btn => {
      btn.classList.toggle('active', parseInt(btn.dataset.days) === days);
    });
    renderTrendChart();
  }

  // ===== 设置页 =====
  async function renderSettings() {
    const crawlerEnabled = await DB.getSetting('crawler_enabled', true);
    const wifiOnly = await DB.getSetting('crawler_wifi_only', true);
    const interval = await DB.getSetting('crawler_interval_minutes', 120);

    const enabledEl = document.getElementById('setting-crawler-enabled');
    if (enabledEl) enabledEl.checked = crawlerEnabled;

    const wifiEl = document.getElementById('setting-wifi-only');
    if (wifiEl) wifiEl.checked = wifiOnly;

    const intervalEl = document.getElementById('setting-interval');
    if (intervalEl) intervalEl.value = interval;

    await renderCrawlerStatus();
    await renderUserPrices();
  }

  // 渲染手动录入的价格记录
  async function renderUserPrices() {
    const el = document.getElementById('user-prices-list');
    if (!el) return;

    const allPrices = await DB.getAll('prices');
    // M3: 手动录入、拍照确认、同行报价卡导入的本地成交价统一展示（众包价不进行情基准）
    const userPrices = allPrices
      .filter(p => p.source === 'user' || p.source === 'share' || p.source_type === 'crowd')
      .sort((a, b) => new Date(b.recorded_at) - new Date(a.recorded_at));

    if (userPrices.length === 0) {
      el.innerHTML = '<div style="text-align:center;color:#888;padding:16px;font-size:14px;line-height:1.6;">暂无本地成交价<br><small>可用「录入新价格」「拍照录入」或扫码导入同行报价卡</small></div>';
      return;
    }

    let html = '';
    for (const p of userPrices.slice(0, 30)) {
      const cat = allCategories.find(c => c.id === p.category_id) || CATEGORIES.find(c => c.id === p.category_id);
      const catName = cat ? `${cat.icon || '📋'} ${cat.name}` : '未知品类';
      const time = new Date(p.recorded_at).toLocaleString('zh-CN', { month: 'short', day: 'numeric', hour: '2-digit', minute: '2-digit' });

      html += `
        <div class="user-price-item">
          <div class="user-price-info">
            <div class="user-price-name">${catName}</div>
            <div class="user-price-values">
              ${p.buy_price ? `<span>收: ¥${p.buy_price.toLocaleString()}</span>` : ''}
              ${p.buy_price && p.sell_price ? '<span class="sep">|</span>' : ''}
              ${p.sell_price ? `<span>卖: ¥${p.sell_price.toLocaleString()}</span>` : ''}
            </div>
            <div class="user-price-time">${p.source_detail || ''}${p.region_code && p.region_code !== 'default' ? ' · ' + p.region_code : ''} · ${time}</div>
          </div>
          <div class="item-actions">
            <button class="icon-btn-sm edit-btn" onclick="App.editUserPrice('${p.id}')" title="编辑">✏️</button>
            <button class="icon-btn-sm del-btn" onclick="App.deleteUserPrice('${p.id}')" title="删除">🗑️</button>
          </div>
        </div>
      `;
    }

    el.innerHTML = html;
  }

  // ✅ 增强：爬虫状态展示，新增数据来源面板
  // 数据状态展示
  async function renderCrawlerStatus() {
    const el = document.getElementById('crawler-status-detail');
    if (!el) return;

    const lastCrawl = await DB.getSetting('last_crawl_at', null);
    const lastStatus = await DB.getSetting('last_crawl_status', null);

    const statusMap = {
      success: { text: '✅ 正常', class: 'ok' },
      simulated: { text: '✅ 行情数据', class: 'ok' },
      failed: { text: '⚠️ 失败', class: 'err' },
      skipped: { text: '⏭️ 跳过', class: 'err' },
    };
    const statusInfo = lastStatus ? statusMap[lastStatus] || { text: lastStatus, class: '' } : { text: '待初始化', class: '' };

    const allPrices = await DB.getAll('prices');
    const userCount = allPrices.filter(p => p.source === 'user').length;
    const realCount = allPrices.filter(p => p.source === 'crawler').length;
    const simCount = allPrices.filter(p =>
      p.source === 'simulated' || p.source === 'seed' ||
      p.source_type === 'simulated' || p.source_type === 'derived'
    ).length;

    // 统计实际数据来源
    const sourceDetails = {};
    allPrices.filter(p => p.source === 'crawler').forEach(p => {
      const src = p.source_detail || '未知来源';
      sourceDetails[src] = (sourceDetails[src] || 0) + 1;
    });

    // 统计远程JSON数据来源
    let remoteSources = [];
    let remoteMeta = null;
    try {
      const resp = await fetch('./data/scraped-prices.json', { cache: 'no-store' });
      if (resp.ok) {
        const remote = await resp.json();
        remoteMeta = remote.meta || null;
        // 统计每个品类来源
        const sourceSet = new Set();
        (remote.prices || []).forEach(p => {
          (p.sources || []).forEach(s => sourceSet.add(s));
        });
        remoteSources = Array.from(sourceSet);
      }
    } catch (e) { /* 忽略 */ }

    let sourceDetailHtml = '';
    if (remoteSources.length > 0) {
      sourceDetailHtml = `
        <div class="crawler-status-item" style="flex-direction:column;align-items:flex-start;">
          <span class="label" style="margin-bottom:6px;">📡 数据来源</span>
          <div style="display:flex;flex-wrap:wrap;gap:4px;">
            ${remoteSources.map(s => {
              let cls = 'simulated';
              if (s.includes('曲合网') || s.includes('生意社') || s.includes('ZZ91')) cls = 'crawler';
              else if (s.includes('估算') || s.includes('修正') || s.includes('推导') || s.includes('参考')) cls = '';
              return `<span class="source-tag ${cls}" style="font-size:12px;">${s}</span>`;
            }).join('')}
          </div>
        </div>
      `;
    }

    el.innerHTML = `
      ${remoteMeta ? `
      <div class="crawler-status-item" style="flex-direction:column;align-items:flex-start;">
        <span class="label" style="margin-bottom:6px;">🧾 数据口径</span>
        <span class="value" style="font-size:12px;line-height:1.5;">
          近 ${remoteMeta.max_age_days} 天有效 · 丢弃过期 ${remoteMeta.stale_dropped} 条 · 上游参考 ${remoteMeta.upstream_reference_items} 条${remoteMeta.region_estimate ? ' · 地区系数为估算' : ''}
        </span>
        ${remoteMeta.data_notice ? `<span class="value" style="font-size:12px;line-height:1.5;opacity:.75;">${remoteMeta.data_notice}</span>` : ''}
      </div>` : ''}
      <div class="crawler-status-item">
        <span class="label">上次更新</span>
        <span class="value">${lastCrawl ? new Date(lastCrawl).toLocaleString('zh-CN') : '从未'}</span>
      </div>
      <div class="crawler-status-item">
        <span class="label">数据状态</span>
        <span class="value ${statusInfo.class}">${statusInfo.text}</span>
      </div>
      <div class="crawler-status-item">
        <span class="label">手动录入</span>
        <span class="value">${userCount} 条</span>
      </div>
      <div class="crawler-status-item">
        <span class="label">🕷️ 真实行情</span>
        <span class="value" style="color:var(--primary);">${realCount} 条</span>
      </div>
      <div class="crawler-status-item">
        <span class="label">📊 模拟/推导（仅参考）</span>
        <span class="value" style="color:#ef6c00;">${simCount} 条</span>
      </div>
      ${sourceDetailHtml}
    `;
  }

  async function updateSetting(key, value) {
    await DB.setSetting(key, value);
    showToast('✅ 设置已保存');

    if (key === 'crawler_enabled' || key === 'crawler_interval_minutes') {
      const enabled = await DB.getSetting('crawler_enabled', true);
      if (enabled) {
        await Crawler.startScheduler();
      } else {
        Crawler.stopScheduler();
      }
    }
  }

  // ===== 弹窗：录入价格 =====
  async function showPriceModal(categoryId = null) {
    editingPriceId = null;
    document.getElementById('modal-price').querySelector('.modal-header h3').textContent = '✏️ 录入成交价';
    const modal = document.getElementById('modal-price');
    const select = document.getElementById('price-category');

    if (!select.options.length) {
      await fillCategorySelects();
    }

    if (categoryId) {
      select.value = categoryId;
    }

    document.getElementById('price-buy').value = '';
    document.getElementById('price-sell').value = '';
    document.getElementById('price-note').value = '';
    document.getElementById('price-compare-hint').classList.remove('show');
    const kgHint = document.getElementById('price-kg-hint');
    if (kgHint) { kgHint.innerHTML = ''; kgHint.classList.remove('show'); }

    modal.classList.remove('hidden');

    if (select.value) {
      await checkPriceCompare();
    }
  }

  async function editUserPrice(id) {
    const record = await DB.get('prices', id);
    if (!record) { showToast('记录不存在'); return; }

    editingPriceId = id;
    document.getElementById('modal-price').querySelector('.modal-header h3').textContent = '✏️ 编辑成交价';
    const select = document.getElementById('price-category');
    if (!select.options.length) await fillCategorySelects();
    select.value = record.category_id;
    document.getElementById('price-buy').value = record.buy_price || '';
    document.getElementById('price-sell').value = record.sell_price || '';
    document.getElementById('price-note').value = record.source_detail || '';
    document.getElementById('price-compare-hint').classList.remove('show');
    const kgHint = document.getElementById('price-kg-hint');
    if (kgHint) { kgHint.innerHTML = ''; kgHint.classList.remove('show'); }
    document.getElementById('modal-price').classList.remove('hidden');
    showPriceKgHint();
  }

  async function deleteUserPrice(id) {
    if (!confirm('确定要删除这条价格记录吗？此操作不可撤销。')) return;
    await DB.deleteItem('prices', id);
    showToast('🗑️ 价格记录已删除');
    await renderMarket();
    await renderUserPrices();
  }

  function showPriceKgHint() {
    const buyInput = document.getElementById('price-buy');
    const sellInput = document.getElementById('price-sell');
    const hint = document.getElementById('price-kg-hint');
    if (!hint) return;

    const buyVal = parseFloat(buyInput?.value);
    const sellVal = parseFloat(sellInput?.value);

    if (!buyVal && !sellVal) {
      hint.classList.remove('show');
      return;
    }

    let text = '';
    if (buyVal) text += `收购: ≈ ${(buyVal / 1000).toFixed(2)} 元/kg`;
    if (buyVal && sellVal) text += '&nbsp;&nbsp;|&nbsp;&nbsp;';
    if (sellVal) text += `卖出: ≈ ${(sellVal / 1000).toFixed(2)} 元/kg`;

    hint.innerHTML = text;
    hint.className = 'compare-hint show';
  }

  async function checkPriceCompare() {
    const catId = document.getElementById('price-category').value;
    const buyInput = document.getElementById('price-buy');
    const sellInput = document.getElementById('price-sell');
    const hint = document.getElementById('price-compare-hint');

    const buyVal = parseFloat(buyInput.value);
    const sellVal = parseFloat(sellInput.value);
    if (!catId || (!buyVal && !sellVal)) {
      hint.classList.remove('show');
      return;
    }

    const regionCode = await DB.getSetting('current_region', 'default');
    const latest = await DB.getLatestPrice(catId, regionCode);
    if (!latest) return;

    const checkVal = buyVal || sellVal;
    const refPrice = buyVal ? latest.buy_price : latest.sell_price;
    const diff = checkVal - refPrice;
    const diffPercent = (diff / refPrice * 100);

    if (Math.abs(diffPercent) < 1) {
      hint.className = 'compare-hint show';
      hint.textContent = '💡 与行情价基本持平';
    } else if (diff > 0) {
      hint.className = 'compare-hint show high';
      hint.textContent = `⚠️ 比行情高 ${diff.toFixed(0)} 元 (+${diffPercent.toFixed(1)}%)`;
    } else {
      hint.className = 'compare-hint show low';
      hint.textContent = `✅ 比行情低 ${Math.abs(diff).toFixed(0)} 元 (${diffPercent.toFixed(1)}%)`;
    }
  }

  async function savePrice() {
    const catId = document.getElementById('price-category').value;
    const buyPrice = parseFloat(document.getElementById('price-buy').value);
    const sellPrice = parseFloat(document.getElementById('price-sell').value);
    const note = document.getElementById('price-note').value;

    if (!catId) { showToast('请选择品类'); return; }
    if (!buyPrice && !sellPrice) { showToast('请输入价格'); return; }

    const regionCode = await DB.getSetting('current_region', 'default');

    if (editingPriceId) {
      // 编辑模式
      const existing = await DB.get('prices', editingPriceId);
      await DB.put('prices', {
        ...existing,
        category_id: catId,
        buy_price: buyPrice || 0,
        sell_price: sellPrice || 0,
        source_detail: note || existing.source_detail || '我记的',
      });
      showToast('✅ 价格已更新');
    } else {
      // 新建模式
      const now = new Date().toISOString();
      await DB.put('prices', {
        id: `user_${catId}_${Date.now()}`,
        category_id: catId,
        buy_price: buyPrice || 0,
        sell_price: sellPrice || 0,
        region_code: regionCode,
        source: 'user',
        source_detail: note || '我记的',
        recorded_at: now,
        created_at: now,
      });
      showToast('✅ 价格已保存');
    }

    editingPriceId = null;
    closeModal('modal-price');
    await renderMarket();
    await renderUserPrices();
  }

  // ===== M2: C+D 拍照录入报价（OCR 草稿 → 逐格校对 → 确认入库） =====
  let ocrDrafts = [];
  let ocrImageId = null;
  let ocrFileDataUrl = null;

  function escapeHtml(v) {
    return String(v == null ? '' : v).replace(/[&<>"']/g,
      c => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));
  }
  function ocrProgress(msg) {
    const el = document.getElementById('ocr-progress');
    if (el) el.textContent = msg || '';
  }
  function fileToDataUrl(file) {
    return new Promise((resolve, reject) => {
      const r = new FileReader();
      r.onload = () => resolve(r.result);
      r.onerror = () => reject(r.error);
      r.readAsDataURL(file);
    });
  }
  function ocrCategories() {
    return (typeof CATEGORIES !== 'undefined') ? CATEGORIES : DB.getAll('categories');
  }

  async function showOcrModal() {
    ocrDrafts = [];
    ocrImageId = null;
    ocrFileDataUrl = null;
    const modal = document.getElementById('modal-ocr');
    if (!modal) return;
    const fileEl = document.getElementById('ocr-file');
    if (fileEl) fileEl.value = '';
    const preview = document.getElementById('ocr-preview');
    if (preview) preview.style.display = 'none';
    const wrap = document.getElementById('ocr-drafts-wrap');
    if (wrap) wrap.style.display = 'none';
    const draftsEl = document.getElementById('ocr-drafts');
    if (draftsEl) draftsEl.innerHTML = '';
    ocrProgress('');

    const st = OCR.status();
    const statusEl = document.getElementById('ocr-engine-status');
    if (statusEl) {
      statusEl.innerHTML = st.loaded
        ? `✅ OCR 引擎就绪（${escapeHtml(st.engine)}）。识别结果先生成草稿，人工确认后才入库。`
        : `ℹ️ OCR 引擎未加载（${escapeHtml(st.modelSizeHint)}）。选图后自动加载；若不可用会切换为手动填写草稿。`;
    }
    try {
      const cfg = await DB.getSetting('ocr_vlm_config', null);
      if (cfg) {
        const set = (id, v) => { const el = document.getElementById(id); if (el) el.value = v || ''; };
        set('ocr-vlm-endpoint', cfg.endpoint);
        set('ocr-vlm-key', cfg.apiKey);
        set('ocr-vlm-model', cfg.model);
      }
    } catch (e) { console.warn('[OCR] 读取视觉模型配置失败', e); }
    modal.classList.remove('hidden');
  }

  async function onOcrFile(event) {
    const file = event.target.files && event.target.files[0];
    if (!file) return;
    if (!/^image\//.test(file.type)) { showToast('请选择图片'); return; }

    try {
      ocrFileDataUrl = await fileToDataUrl(file);
      const preview = document.getElementById('ocr-preview');
      if (preview) { preview.src = ocrFileDataUrl; preview.style.display = 'block'; }

      // 原图只存本机，供 raw_ref 溯源
      ocrImageId = `ocrimg_${Date.now()}`;
      try {
        await DB.put('ocr_images', { id: ocrImageId, blob: file, created_at: new Date().toISOString() });
      } catch (e) { console.warn('[OCR] 原图保存失败:', e); ocrImageId = null; }

      await DB.clear('ocr_drafts');
      const today = new Date().toISOString().slice(0, 10);
      ocrProgress('准备识别...');
      try {
        const res = await OCR.recognize(file, ocrProgress);
        ocrProgress(`识别到 ${res.texts.length} 段文字，正在还原表格...`);
        ocrDrafts = OCR.parseQuoteTable(res.texts, {
          categories: await ocrCategories(), defaultDate: today,
        });
        if (!ocrDrafts.length) {
          ocrDrafts = OCR.blankDrafts(3, today);
          ocrProgress('未能自动还原表格，已生成空白行，请手动填写。');
        } else {
          const pending = ocrDrafts.filter(d => d.needs_review).length;
          ocrProgress(`生成 ${ocrDrafts.length} 行草稿，其中 ${pending} 行待确认。`);
        }
      } catch (e) {
        console.warn('[OCR] 引擎不可用:', e);
        ocrDrafts = OCR.blankDrafts(3, today);
        ocrProgress('OCR 引擎未就绪，已切换为手动填写草稿（不影响入库）。');
      }
      await DB.bulkPut('ocr_drafts', ocrDrafts.map(d => ({ ...d, created_at: new Date().toISOString() })));
      await renderOcrDrafts();
    } catch (e) {
      console.error('[OCR] 处理图片失败:', e);
      ocrProgress('处理图片失败：' + e.message);
    }
  }

  async function renderOcrDrafts() {
    const wrap = document.getElementById('ocr-drafts-wrap');
    const el = document.getElementById('ocr-drafts');
    if (!wrap || !el) return;
    if (!ocrDrafts.length) { wrap.style.display = 'none'; return; }
    wrap.style.display = 'block';

    const cats = await ocrCategories();
    const catOptions = (selected) => cats.map(c =>
      `<option value="${escapeHtml(c.id)}"${c.id === selected ? ' selected' : ''}>${escapeHtml(c.name)}</option>`).join('');
    const inputStyle = 'width:100%;padding:6px;border:1px solid #ddd;border-radius:6px;font-size:12px;box-sizing:border-box;';

    el.innerHTML = ocrDrafts.map((d, i) => {
      const warn = !!d.needs_review;
      const conf = Number(d.confidence || 0);
      const bg = warn ? '#fff8e1' : '#f8f9fa';
      const border = warn ? '#f9ab00' : '#e8eaed';
      const id = escapeHtml(d.id);
      const sel = `<select onchange="App.updateOcrDraft('${id}','category_id',this.value)" style="${inputStyle}"><option value="">未匹配</option>${catOptions(d.category_id)}</select>`;
      const cell = (label, control) =>
        `<label style="font-size:11px;color:#666;display:block;">${label}${control}</label>`;
      return `<div style="background:${bg};border:1px solid ${border};border-radius:8px;padding:8px;margin-bottom:8px;">
        <div style="display:flex;justify-content:space-between;align-items:center;margin-bottom:6px;gap:6px;">
          <span style="font-size:12px;font-weight:600;">第 ${i + 1} 行 ${warn ? '⚠️ 待确认' : '✅ 可入库'}</span>
          <span style="font-size:11px;color:#888;flex:1;">置信度 ${(conf * 100).toFixed(0)}%</span>
          <button onclick="App.removeOcrDraft('${id}')" style="border:none;background:none;color:#d93025;font-size:16px;cursor:pointer;">×</button>
        </div>
        <div style="display:grid;grid-template-columns:1fr 1fr;gap:6px;">
          ${cell('品名', `<input value="${escapeHtml(d.name)}" oninput="App.updateOcrDraft('${id}','name',this.value)" style="${inputStyle}">`)}
          ${cell('品类', sel)}
          ${cell('收购价', `<input type="number" step="any" value="${escapeHtml(d.buy_price)}" oninput="App.updateOcrDraft('${id}','buy_price',this.value)" style="${inputStyle}">`)}
          ${cell('卖出价', `<input type="number" step="any" value="${escapeHtml(d.sell_price)}" oninput="App.updateOcrDraft('${id}','sell_price',this.value)" style="${inputStyle}">`)}
          ${cell('地区', `<input value="${escapeHtml(d.region)}" oninput="App.updateOcrDraft('${id}','region',this.value)" style="${inputStyle}">`)}
          ${cell('日期', `<input type="date" value="${escapeHtml(d.date)}" oninput="App.updateOcrDraft('${id}','date',this.value)" style="${inputStyle}">`)}
        </div>
        ${d.raw_text ? `<div style="font-size:10px;color:#aaa;margin-top:4px;overflow:hidden;text-overflow:ellipsis;white-space:nowrap;">原文：${escapeHtml(d.raw_text)}</div>` : ''}
      </div>`;
    }).join('');
  }

  async function updateOcrDraft(id, field, value) {
    const d = ocrDrafts.find(x => x.id === id);
    if (!d) return;
    d[field] = value;
    // 用户手动校对后，若品类与价格齐备则不再阻塞（置信度仍保留原值供溯源）
    if (d.category_id && (Number(d.buy_price) > 0 || Number(d.sell_price) > 0)) d.needs_review = false;
    try { await DB.put('ocr_drafts', d); } catch (e) { console.warn('[OCR] 草稿保存失败', e); }
  }

  async function removeOcrDraft(id) {
    ocrDrafts = ocrDrafts.filter(d => d.id !== id);
    try { await DB.deleteItem('ocr_drafts', id); } catch (e) { console.warn('[OCR] 草稿删除失败', e); }
    await renderOcrDrafts();
  }

  async function addOcrDraft() {
    const today = new Date().toISOString().slice(0, 10);
    const d = OCR.blankDrafts(1, today)[0];
    ocrDrafts.push(d);
    try { await DB.put('ocr_drafts', { ...d, created_at: new Date().toISOString() }); } catch (e) { /* 忽略 */ }
    await renderOcrDrafts();
  }

  async function confirmOcrDrafts() {
    if (!ocrDrafts.length) { showToast('请先选择图片'); return; }
    const regionCode = await DB.getSetting('current_region', 'default');
    const now = new Date().toISOString();
    const valid = ocrDrafts.filter(d => d.category_id && (Number(d.buy_price) > 0 || Number(d.sell_price) > 0));
    if (!valid.length) { showToast('请至少填写一行的品类与价格'); return; }

    const records = valid.map((d, i) => ({
      id: `crowd_${Date.now()}_${i}`,
      category_id: d.category_id,
      buy_price: Number(d.buy_price) || 0,
      sell_price: Number(d.sell_price) || 0,
      region_code: regionCode,
      source: 'user',
      source_type: 'crowd',
      source_detail: `拍照录入 · ${d.date || now.slice(0, 10)}${Number(d.confidence) < OCR.LOW_CONFIDENCE ? ' · 待复核' : ''}`,
      confidence: Number(d.confidence) || 0.5,
      raw_ref: ocrImageId ? `ocr_image:${ocrImageId}` : null,
      needs_review: false,
      region_kind: 'geo',
      recorded_at: d.date ? `${d.date}T12:00:00.000Z` : now,
      created_at: now,
    }));

    await DB.bulkPut('prices', records);
    await DB.clear('ocr_drafts');
    ocrDrafts = [];
    closeModal('modal-ocr');
    showToast(`✅ 已录入 ${records.length} 条本地成交价`);
    await renderMarket();
    await renderUserPrices();
  }

  async function ocrViaVLM() {
    if (!ocrFileDataUrl) { showToast('请先选择图片'); return; }
    const get = (id) => { const el = document.getElementById(id); return el ? el.value.trim() : ''; };
    const cfg = {
      endpoint: get('ocr-vlm-endpoint'),
      apiKey: get('ocr-vlm-key'),
      model: get('ocr-vlm-model') || 'gpt-4o-mini',
      categories: await ocrCategories(),
    };
    if (!cfg.endpoint || !cfg.apiKey) { showToast('请填写接口地址与密钥'); return; }
    try {
      await DB.setSetting('ocr_vlm_config', { endpoint: cfg.endpoint, apiKey: cfg.apiKey, model: cfg.model });
      ocrDrafts = await OCR.recognizeWithVLM(ocrFileDataUrl, cfg, ocrProgress);
      await DB.clear('ocr_drafts');
      await DB.bulkPut('ocr_drafts', ocrDrafts.map(d => ({ ...d, created_at: new Date().toISOString() })));
      ocrProgress(`视觉模型返回 ${ocrDrafts.length} 行，请逐格校对后入库。`);
      await renderOcrDrafts();
    } catch (e) {
      ocrProgress('视觉模型识别失败：' + e.message);
      showToast('识别失败：' + e.message);
    }
  }

  // ===== 弹窗：记账 =====
  function showLedgerModal() {
    editingLedgerId = null;
    document.getElementById('modal-ledger').querySelector('.modal-header h3').textContent = '📋 新建记录';
    const modal = document.getElementById('modal-ledger');
    document.getElementById('ledger-weight').value = '';
    document.getElementById('ledger-unit-price').value = '';
    document.getElementById('ledger-counterparty').value = '';
    document.getElementById('ledger-note').value = '';
    const jinHint = document.getElementById('ledger-jin-hint');
    if (jinHint) { jinHint.innerHTML = ''; jinHint.classList.remove('show'); }
    setLedgerType('buy');
    modal.classList.remove('hidden');
  }

  async function editLedger(id) {
    const record = await DB.get('ledger', id);
    if (!record) { showToast('记录不存在'); return; }

    editingLedgerId = id;
    document.getElementById('modal-ledger').querySelector('.modal-header h3').textContent = '✏️ 编辑记录';
    setLedgerType(record.type);
    document.getElementById('ledger-category').value = record.category_id;
    document.getElementById('ledger-weight').value = record.weight;
    document.getElementById('ledger-unit-price').value = record.unit_price;
    document.getElementById('ledger-counterparty').value = record.counterparty || '';
    document.getElementById('ledger-note').value = record.note || '';
    document.getElementById('modal-ledger').classList.remove('hidden');
    showLedgerJinHint();
  }

  async function deleteLedger(id) {
    if (!confirm('确定要删除这条记录吗？此操作不可撤销。')) return;
    await DB.deleteItem('ledger', id);
    showToast('🗑️ 记录已删除');
    await renderLedger();
  }

  function showLedgerJinHint() {
    const input = document.getElementById('ledger-unit-price');
    const hint = document.getElementById('ledger-jin-hint');
    if (!hint) return;
    const val = parseFloat(input?.value);
    if (!val) { hint.classList.remove('show'); return; }
    hint.innerHTML = `≈ ${(val / 1000).toFixed(2)} 元/kg`;
    hint.className = 'compare-hint show';
  }

  function setLedgerType(type) {
    ledgerType = type;
    document.querySelectorAll('.type-btn').forEach(btn => {
      btn.classList.toggle('active', btn.dataset.type === type);
    });
  }

  async function saveLedger() {
    const catId = document.getElementById('ledger-category').value;
    const weight = parseFloat(document.getElementById('ledger-weight').value);
    const unitPrice = parseFloat(document.getElementById('ledger-unit-price').value);
    const counterparty = document.getElementById('ledger-counterparty').value;
    const note = document.getElementById('ledger-note').value;

    if (!catId) { showToast('请选择品类'); return; }
    if (!weight || !unitPrice) { showToast('请输入重量和单价'); return; }

    const total = weight * unitPrice;

    if (editingLedgerId) {
      // 编辑模式：保留原有 id 和 created_at
      const existing = await DB.get('ledger', editingLedgerId);
      await DB.put('ledger', {
        ...existing,
        type: ledgerType,
        category_id: catId,
        weight: weight,
        unit_price: unitPrice,
        total: total,
        counterparty: counterparty || '',
        note: note || '',
      });
      showToast('✅ 记录已更新');
    } else {
      // 新建模式
      const now = new Date().toISOString();
      await DB.put('ledger', {
        id: `ledger_${Date.now()}`,
        type: ledgerType,
        category_id: catId,
        weight: weight,
        unit_price: unitPrice,
        total: total,
        counterparty: counterparty || '',
        note: note || '',
        recorded_at: now,
        created_at: now,
      });
      showToast('✅ 记录已保存');
    }

    editingLedgerId = null;
    closeModal('modal-ledger');
    await renderLedger();
  }

  // ===== 工具函数 =====
  function closeModal(modalId) {
    document.getElementById(modalId).classList.add('hidden');
  }

  function showToast(message) {
    const toast = document.getElementById('toast');
    toast.textContent = message;
    toast.style.display = 'block';
    clearTimeout(toast._timer);
    toast._timer = setTimeout(() => {
      toast.style.display = 'none';
    }, 2500);
  }

  function getTimeAgo(dateStr) {
    const diff = Date.now() - new Date(dateStr).getTime();
    const minutes = Math.floor(diff / 60000);
    const hours = Math.floor(diff / 3600000);
    const days = Math.floor(diff / 86400000);

    if (minutes < 1) return '刚刚';
    if (minutes < 60) return `${minutes}分钟前`;
    if (hours < 24) return `${hours}小时前`;
    if (days < 30) return `${days}天前`;
    return new Date(dateStr).toLocaleDateString('zh-CN');
  }

  async function fillCategorySelects() {
    const categories = CATEGORIES;
    const priceSelect = document.getElementById('price-category');
    const ledgerSelect = document.getElementById('ledger-category');

    const options = categories.map(c => `<option value="${c.id}">${c.icon} ${c.name} (${c.unit})</option>`).join('');

    if (priceSelect && !priceSelect.options.length) {
      priceSelect.innerHTML = options;
    }
    if (ledgerSelect && !ledgerSelect.options.length) {
      ledgerSelect.innerHTML = options;
    }
  }

  async function refreshData() {
    showToast('🔄 正在刷新...');
    regionalPricesCache = null;
    await renderMarket();
    await renderMarketEvents();
    await renderUpstreamReference();
    await renderLedger();
    await Crawler.restoreStatusBar();
    showToast('✅ 已刷新');
  }

  // 监听价格输入变化
  document.addEventListener('input', (e) => {
    if (e.target.id === 'price-buy' || e.target.id === 'price-sell' || e.target.id === 'price-category') {
      if (!document.getElementById('modal-price').classList.contains('hidden')) {
        App.checkPriceCompare();
      }
    }
  });

  // 监听在线状态
  window.addEventListener('online', async () => {
    showToast('🌐 网络已恢复');
    const enabled = await DB.getSetting('crawler_enabled', true);
    if (enabled) {
      Crawler.runCrawl(false);
    }
  });

  window.addEventListener('offline', () => {
    showToast('📴 已离线 · 仍可查看历史数据');
  });

  // 点击弹窗背景关闭
  document.querySelectorAll('.modal-overlay').forEach(overlay => {
    overlay.addEventListener('click', (e) => {
      if (e.target === overlay) {
        overlay.classList.add('hidden');
      }
    });
  });

  // ESC 键关闭弹窗
  document.addEventListener('keydown', (e) => {
    if (e.key === 'Escape') {
      document.querySelectorAll('.modal-overlay:not(.hidden)').forEach(overlay => {
        overlay.classList.add('hidden');
      });
    }
  });

    // ===== 站点认证管理 =====
  let currentAuthConfigId = null;

  async function showAuthModal(configId) {
    currentAuthConfigId = configId;
    const configs = await DB.getAll('crawler_configs');
    const config = configs.find(c => c.id === configId);
    if (!config) return;

    let authInfo = { required: false, fields: [] };
    try { authInfo = JSON.parse(config.auth || '{}'); } catch (e) {}

    let userAuth = {};
    try { userAuth = JSON.parse(config.user_auth || '{}'); } catch (e) {}

    const body = document.getElementById('auth-modal-body');
    let html = `
      <div style="margin-bottom:12px;padding:10px;background:#f5f6f8;border-radius:8px;">
        <div style="font-weight:600;">${config.website_name}</div>
        <div style="font-size:13px;color:#666;margin-top:4px;">${config.base_url}</div>
        ${authInfo.required ? `<div style="font-size:12px;color:#e53935;margin-top:4px;">⚠️ ${authInfo.description}</div>` : ''}
      </div>
    `;

    if (!authInfo.required) {
      html += '<div style="text-align:center;color:#666;padding:20px;">该站点无需认证</div>';
    } else {
      for (const field of (authInfo.fields || [])) {
        const val = userAuth[field.key] || '';
        if (field.type === 'textarea') {
          html += `
            <div class="form-group">
              <label>${field.label}</label>
              <textarea id="auth-${field.key}" rows="3" placeholder="${field.placeholder || ''}" style="width:100%;padding:10px;border:1px solid #ddd;border-radius:8px;font-size:14px;resize:vertical;">${val}</textarea>
            </div>
          `;
        } else {
          html += `
            <div class="form-group">
              <label>${field.label}</label>
              <input type="text" id="auth-${field.key}" value="${val}" placeholder="${field.placeholder || ''}" style="width:100%;padding:10px;border:1px solid #ddd;border-radius:8px;font-size:14px;">
            </div>
          `;
        }
      }

      html += `
        <div style="margin-top:12px;font-size:12px;color:#888;line-height:1.6;">
          💡 <strong>如何获取？</strong><br>
          1. 用电脑浏览器打开目标网站并登录<br>
          2. F12 → Network → 刷新页面 → 任意请求右键 Copy → Copy as cURL (bash)<br>
          3. 提取 Cookie / Token 填入上方
        </div>
      `;
    }

    body.innerHTML = html;
    document.getElementById('modal-auth').classList.remove('hidden');
  }

  async function saveAuth() {
    if (!currentAuthConfigId) return;
    const configs = await DB.getAll('crawler_configs');
    const config = configs.find(c => c.id === currentAuthConfigId);
    if (!config) return;

    let authInfo = { required: false, fields: [] };
    try { authInfo = JSON.parse(config.auth || '{}'); } catch (e) {}

    const userAuth = {};
    if (authInfo.fields) {
      for (const field of authInfo.fields) {
        const el = document.getElementById(`auth-${field.key}`);
        if (el && el.value.trim()) {
          userAuth[field.key] = el.value.trim();
        }
      }
    }

    await DB.put('crawler_configs', {
      ...config,
      user_auth: JSON.stringify(userAuth),
    });

    closeModal('modal-auth');
    showToast('✅ 认证信息已保存');
    await renderCrawlerStatus();
  }

  async function testAuth() {
    if (!currentAuthConfigId) return;
    showToast('🧪 正在测试连接...');

    const configs = await DB.getAll('crawler_configs');
    const config = configs.find(c => c.id === currentAuthConfigId);
    if (!config) return;

    // 解析认证配置
    let siteAuth = null;
    try { siteAuth = JSON.parse(config.auth || '{}'); } catch (e) {}

    // 解析用户填入的认证信息
    let userAuth = {};
    try { userAuth = JSON.parse(config.user_auth || '{}'); } catch (e) {}

    const customHeaders = { ...userAuth };

    // 调用 fetchPage 测试（传入 authConfig 以增强登录检测）
    const result = await Crawler._testFetchPage(config.base_url, customHeaders, siteAuth);

    if (result.success) {
      showToast('✅ 连接成功！可以正常抓取');
    } else if (result.errorDetail && /登录页/.test(result.errorDetail)) {
      showToast('❌ 返回登录页，Cookie 可能已失效，请去"设置→站点认证"更新');
    } else {
      showToast('❌ 连接失败: ' + (result.errorDetail || '未知错误').slice(0, 50));
    }
  }

  return {
    init, switchTab, filterCategories, setFilter, toggleFavorite,
    showPriceDetail, showPriceModal, savePrice, checkPriceCompare,
    showLedgerModal, setLedgerType, saveLedger,
    closeModal, showToast, refreshData,
    renderMarket, renderMarketEvents, renderUpstreamReference, renderLedger, renderTrendChart, setTrendPeriod,
    setViewRegion, showRegionalPrices, pickRegion,
    renderSettings, renderCrawlerStatus, renderUserPrices, updateSetting,
    showAuthModal, saveAuth, testAuth,
    showPriceKgHint,
    editLedger, deleteLedger, editUserPrice, deleteUserPrice,
    showLedgerJinHint,
    showOcrModal, onOcrFile, renderOcrDrafts, updateOcrDraft,
    removeOcrDraft, addOcrDraft, confirmOcrDrafts, ocrViaVLM,
  };
})();

// 启动应用
document.addEventListener('DOMContentLoaded', () => {
  App.init();
});