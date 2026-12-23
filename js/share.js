/**
 * 点对点分享 - 二维码报价卡 v2
 *
 * 设计目标（M3）：
 *  1. 只分享「本地真实成交价」(crowd)，不把爬虫基准价/模拟价冒充成交价发出去；
 *  2. 报价卡带地区 code/名称、region_kind、日期、source_type，扫码导入后不丢；
 *  3. 保持对 v1 旧卡 {"d":[[cid,buy,sell]]} 的双向兼容；
 *  4. 分页带序号前缀，可乱序扫、重复扫自动跳过，并显示进度；
 *  5. 导入按卡信息去重，且写入后可在「手动记录管理」中看到。
 *
 * 卡格式（短 key 控制 QR 体积）：
 *  {"v":2,"p":3,"r":"sc_my","n":"四川绵阳","k":"geo","t":"2026-12-23","s":"crowd",
 *   "d":[["metal_copper",78500,80100]]}
 *  d 每项前三位固定为 [category_id, buy_price, sell_price]（v1 读取端只读前三位），
 *  可选第 4 位为该行日期（与卡日期不同时才有）、第 5 位为 confidence。
 *
 * 分页文本：两位 36 进制序号 + '|' + 300 字符片段，例如 "00|{\"v\":2,\"p\":3,..."
 */
const Share = (() => {
  const PAGE = 300;
  const MAX_SCAN_PAGES = 24;

  let scanActive = false;
  let html5QrScanner = null;
  let scanBuffer = '';           // v1 旧卡：顺序拼接
  let scanParts = {};            // v2 新卡：序号 -> 片段
  let scannedPageCount = 0;
  let expectedPages = null;
  let shareRegion = null;        // 当前选中的报价卡地区

  function esc(s) {
    return String(s == null ? '' : s).replace(/[&<>"']/g, c =>
      ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));
  }

  function showToast(msg) {
    const t = document.getElementById('toast');
    if (!t) return;
    t.textContent = msg; t.style.display = 'block';
    clearTimeout(t._timer);
    t._timer = setTimeout(() => { t.style.display = 'none'; }, 3000);
  }

  // ========== 报价卡构建（纯函数，便于测试） ==========

  /** 是否属于「本地真实成交价」：手动录入 / 拍照确认 / 同行分享导入 */
  function isCrowd(p) {
    return p.source_type === 'crowd' || p.source === 'user' || p.source === 'share';
  }

  /** ISO 或日期字符串 -> 本地 YYYY-MM-DD */
  function dateOf(v) {
    if (!v) return '';
    const s = String(v);
    if (/^\d{4}-\d{2}-\d{2}$/.test(s)) return s;
    const d = new Date(s);
    if (isNaN(d.getTime())) return '';
    const pad = n => String(n).padStart(2, '0');
    return `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())}`;
  }

  /**
   * 从价格记录构建报价卡。
   * @param {Array} prices DB.getAll('prices') 结果
   * @param {Object} opts {regionCode, regionName, regionKind, today}
   * @returns {Object|null} 卡对象，无有效众包价时返回 null
   */
  function buildCard(prices, opts = {}) {
    const regionCode = opts.regionCode || 'default';
    const today = opts.today || dateOf(new Date().toISOString());
    const candidates = (prices || [])
      .filter(p => isCrowd(p))
      .filter(p => (p.region_code || 'default') === regionCode)
      .filter(p => p.category_id && (Number(p.buy_price) > 0 || Number(p.sell_price) > 0));

    if (candidates.length === 0) return null;

    // 每个品类只保留最新一条
    const latest = {};
    for (const p of candidates) {
      const prev = latest[p.category_id];
      if (!prev || new Date(p.recorded_at || 0) >= new Date(prev.recorded_at || 0)) {
        latest[p.category_id] = p;
      }
    }
    const rows = Object.values(latest).sort((a, b) => String(a.category_id).localeCompare(String(b.category_id)));
    if (rows.length === 0) return null;

    const dates = rows.map(p => dateOf(p.recorded_at)).filter(Boolean);
    const cardDate = dates.length ? dates.sort().reverse()[0] : today;

    const d = rows.map(p => {
      const row = [p.category_id, Number(p.buy_price) || 0, Number(p.sell_price) || 0];
      const rowDate = dateOf(p.recorded_at) || cardDate;
      const conf = typeof p.confidence === 'number' ? Number(p.confidence.toFixed(2)) : 0.9;
      // 只有与卡日期不一致、或置信度非默认时才追加，尽量压缩二维码体积
      if (rowDate !== cardDate || conf !== 0.9) row.push(rowDate === cardDate ? '' : rowDate, conf);
      return row;
    });

    return {
      v: 2,
      r: regionCode,
      n: opts.regionName || regionCode,
      k: opts.regionKind || 'geo',
      t: cardDate,
      s: 'crowd',
      d,
    };
  }

  /** 卡 -> 分页文本数组（带序号前缀） */
  function encodePages(card) {
    // p 放最前面，第一页即可用正则读出总页数，扫描端能显示进度
    const json = JSON.stringify({
      v: card.v || 2, p: 0, r: card.r, n: card.n, k: card.k,
      t: card.t, s: card.s, d: card.d,
    });
    const placeholder = `"p":0`;
    const prefix = json.substring(0, json.indexOf(placeholder));
    const suffix = json.substring(json.indexOf(placeholder) + placeholder.length);
    // 固定点迭代：页数字段长度会随页数位数变化，收敛后再分页
    let total = 1;
    for (let i = 0; i < 5; i++) {
      const len = prefix.length + `"p":${total}`.length + suffix.length;
      const next = Math.ceil(len / PAGE);
      if (next === total) break;
      total = next;
    }
    const finalJson = prefix + `"p":${total}` + suffix;
    return {
      json: finalJson,
      size: finalJson.length,
      totalPages: total,
      pages: Array.from({ length: total }, (_, i) =>
        `${i.toString(36).padStart(2, '0')}|${finalJson.substring(i * PAGE, (i + 1) * PAGE)}`
      ),
    };
  }

  /**
   * 已收集的分页片段 -> 完整 JSON 字符串；未集齐返回 null。
   * @param {Object} parts 序号(数字/字符串) -> 带前缀或不带前缀的片段
   */
  function decodePages(parts) {
    const keys = Object.keys(parts).filter(k => parts[k] != null && parts[k] !== '');
    if (keys.length === 0) return null;
    const first = String(parts[0] || '');
    const m = first.match(/"p":(\d+)/);
    const total = m ? parseInt(m[1], 10) : null;
    if (!total || total < 1 || total > MAX_SCAN_PAGES) return null;
    const chunks = [];
    for (let i = 0; i < total; i++) {
      const v = parts[i] != null ? parts[i] : parts[String(i)];
      if (v == null || v === '') return null;
      chunks.push(String(v).replace(/^[0-9a-z]{2}\|/, ''));
    }
    return chunks.join('');
  }

  /**
   * 卡 -> 待写入 prices 的记录（不含去重）。
   * v1 旧卡按原有语义导入，但补上统一数据层字段。
   */
  function buildRecords(card, nowISO) {
    const now = nowISO || new Date().toISOString();
    const v = card.v || 1;
    const regionCode = (v === 2 && card.r) ? card.r : 'default';
    const regionName = (v === 2 && card.n) ? card.n : '';
    const regionKind = (v === 2 && card.k) ? card.k : 'geo';
    const cardDate = (v === 2 && card.t) ? card.t : '';
    const sourceType = (v === 2 && card.s) ? card.s : 'crowd';
    const label = regionName || (regionCode === 'default' ? '未标注地区' : regionCode);

    return (card.d || [])
      .filter(p => Array.isArray(p) && p[0] && (Number(p[1]) > 0 || Number(p[2]) > 0))
      .map(p => {
        const rowDate = (v === 2 && p[3]) ? p[3] : cardDate;
        const confidence = (v === 2 && typeof p[4] === 'number') ? p[4] : (v === 2 ? 0.9 : 0.8);
        const detail = v === 2
          ? `👥 同行报价卡 · ${label} · ${rowDate || '无日期'}`
          : '👥 好友分享（旧格式，无地区/日期）';
        return {
          id: `share_${p[0]}_${Date.now()}_${Math.random().toString(36).substr(2, 4)}`,
          category_id: p[0],
          buy_price: Number(p[1]) || 0,
          sell_price: Number(p[2]) || 0,
          region_code: regionCode,
          region_kind: regionKind,
          source: 'share',
          source_type: sourceType,
          source_detail: detail,
          confidence,
          raw_ref: v === 2 ? {
            type: 'share_card', version: 2, region_code: regionCode,
            region_name: regionName, date: cardDate,
          } : { type: 'share_card', version: 1 },
          needs_review: false,
          recorded_at: rowDate ? `${rowDate}T12:00:00.000Z` : now,
          created_at: now,
        };
      });
  }

  /** 重复导入判定：同一张卡的同品类同价同地区同日期只入一次 */
  function recordKey(p) {
    const ref = p.raw_ref || {};
    const d = p.raw_ref && p.raw_ref.date ? p.raw_ref.date : dateOf(p.recorded_at);
    return [p.category_id, p.buy_price, p.sell_price, p.region_code, d, ref.version || 1].join('|');
  }

  // ========== 二维码生成 ==========
  async function showShareQR() {
    const container = document.getElementById('qr-page');
    if (!container) return;

    const allPrices = await DB.getAll('prices');
    const crowd = allPrices.filter(isCrowd);
    if (crowd.length === 0) {
      showToast('⚠️ 还没有本地成交价，请先用「录入新价格」或「拍照录入」');
      return;
    }

    // 可选地区：优先当前设置，再按记录里出现过的地区补齐
    const currentRegion = await DB.getSetting('current_region', 'default');
    const codes = Array.from(new Set([currentRegion, ...crowd.map(p => p.region_code || 'default')]));
    if (!shareRegion || !codes.includes(shareRegion)) shareRegion = currentRegion;

    // 地区名称尽量从 regions store 取，取不到就用 code
    let regionName = shareRegion;
    let regionKind = 'geo';
    try {
      const regions = await DB.getAll('regions');
      const hit = regions.find(r => r.id === shareRegion || r.code === shareRegion);
      if (hit) { regionName = hit.name || shareRegion; regionKind = hit.region_kind || 'geo'; }
    } catch (e) { /* regions store 可能为空，忽略 */ }

    const sel = document.getElementById('qr-region-select');
    if (sel) {
      sel.innerHTML = codes.map(c => `<option value="${esc(c)}"${c === shareRegion ? ' selected' : ''}>${esc(c)}</option>`).join('');
    }

    const card = buildCard(allPrices, {
      regionCode: shareRegion, regionName, regionKind,
      today: dateOf(new Date().toISOString()),
    });
    if (!card) {
      showToast('⚠️ 该地区暂无本地成交价，请切换地区');
      return;
    }

    const encoded = encodePages(card);
    const sizeEl = document.getElementById('qr-data-size');
    if (sizeEl) sizeEl.textContent = `${card.d.length} 条成交价 · ${encoded.size} 字符 · ${encoded.totalPages} 页`;

    const info = document.getElementById('qr-card-info');
    if (info) {
      info.innerHTML = `<strong>${esc(card.n)}</strong> · ${esc(card.t)} · <span style="color:#1a73e8;">本地成交价</span>` +
        `<div style="font-size:11px;color:#999;margin-top:4px;">地区码 ${esc(card.r)} · ${esc(card.k)} · 来源 ${esc(card.s)}</div>`;
    }

    container.dataset.json = encoded.json;
    container.dataset.page = '1';
    container.dataset.total = String(encoded.totalPages);
    container.dataset.pages = JSON.stringify(encoded.pages);

    document.getElementById('modal-share-qr').classList.remove('hidden');
    renderCurrentPage();
  }

  function setShareRegion(code) {
    shareRegion = code;
    showShareQR();
  }

  function renderCurrentPage() {
    const container = document.getElementById('qr-page');
    if (!container) return;
    const page = parseInt(container.dataset.page);
    const total = parseInt(container.dataset.total);
    const pages = JSON.parse(container.dataset.pages);

    const qrDiv = document.getElementById('qr-code-display');
    qrDiv.innerHTML = '';

    const pageInfo = document.getElementById('qr-page-info');
    if (pageInfo) pageInfo.textContent = `第 ${page}/${total} 页`;

    const prev = document.getElementById('qr-prev');
    const next = document.getElementById('qr-next');
    if (prev) prev.style.display = page > 1 ? 'inline-block' : 'none';
    if (next) next.style.display = page < total ? 'inline-block' : 'none';

    try {
      new QRCode(qrDiv, {
        text: pages[page - 1],
        width: 280,
        height: 280,
        colorDark: '#000000',
        colorLight: '#ffffff',
        correctLevel: QRCode.CorrectLevel.L,
      });
    } catch (e) {
      qrDiv.innerHTML = '<div style="color:red;padding:20px;">QR生成失败</div>';
    }
  }

  function prevPage() {
    const c = document.getElementById('qr-page');
    const p = parseInt(c.dataset.page);
    if (p > 1) { c.dataset.page = p - 1; renderCurrentPage(); }
  }

  function nextPage() {
    const c = document.getElementById('qr-page');
    const p = parseInt(c.dataset.page);
    const t = parseInt(c.dataset.total);
    if (p < t) { c.dataset.page = p + 1; renderCurrentPage(); }
  }

  // ========== 二维码扫描 ==========
  function resetScanState() {
    scanBuffer = '';
    scanParts = {};
    scannedPageCount = 0;
    expectedPages = null;
  }

  async function startScan() {
    const modal = document.getElementById('modal-scan-qr');
    const reader = document.getElementById('qr-reader');
    if (!modal || !reader) return;

    resetScanState();
    updateScanStatus('请对准二维码');
    modal.classList.remove('hidden');
    reader.innerHTML = '<div id="qr-reader-inner" style="width:100%;max-width:300px;margin:0 auto;"></div>';

    try {
      html5QrScanner = new Html5Qrcode('qr-reader-inner');
      scanActive = true;
      await html5QrScanner.start(
        { facingMode: 'environment' },
        { fps: 10, qrbox: { width: 250, height: 250 } },
        onScan,
        () => {}
      );
    } catch (e) {
      reader.innerHTML = `<div style="color:#e53935;padding:20px;text-align:center;">⚠️ 无法启动摄像头<br><small>${esc(e.message || '请授予权限')}</small></div>`;
    }
  }

  function updateScanStatus(msg) {
    const el = document.getElementById('scan-status');
    if (el) el.textContent = msg;
  }

  /** 处理一次扫码结果；导出为内部函数便于单元测试 */
  function onScan(text) {
    if (!text) return;

    // A) 无前缀的完整卡（v1 旧卡 {"d":[...]}，或手工复制的完整 JSON）
    if (text.trim().startsWith('{')) {
      try {
        const data = JSON.parse(text);
        if (data && Array.isArray(data.d)) { stopAndImport(text); return; }
      } catch (e) { /* 不完整则落到分页逻辑 */ }
    }

    // B) v2 分页片段：'NN|chunk'，按序号归位，天然支持乱序与重复
    const m = String(text).match(/^([0-9a-z]{2})\|([\s\S]*)$/);
    if (m) {
      const idx = parseInt(m[1], 36);
      if (scanParts[idx] === m[2]) { updateScanStatus('这一页已扫过，请翻到下一页'); return; }
      scanParts[idx] = m[2];
      scannedPageCount = Object.keys(scanParts).length;
      const first = scanParts[0] || '';
      const pm = String(first).match(/"p":(\d+)/);
      if (pm) expectedPages = parseInt(pm[1], 10);
      const progress = expectedPages ? `${scannedPageCount}/${expectedPages}` : `${scannedPageCount}`;
      updateScanStatus(`已扫描 ${progress} 页`);

      const json = decodePages(scanParts);
      if (json) { stopAndImport(json); return; }
      if (scannedPageCount >= MAX_SCAN_PAGES) {
        updateScanStatus('⚠️ 页数异常，请点「重置扫描」后重试');
      }
      return;
    }

    // C) v1 旧卡的分页片段：无前缀，只能顺序拼接（保留原行为）
    scanBuffer += text;
    scannedPageCount++;
    updateScanStatus(`已扫描 ${scannedPageCount} 段`);
    try {
      const data = JSON.parse(scanBuffer);
      if (data && Array.isArray(data.d)) { stopAndImport(scanBuffer); return; }
    } catch (e) { /* 继续等待 */ }
    if (scannedPageCount >= MAX_SCAN_PAGES) {
      updateScanStatus('⚠️ 数据不完整，请点「重置扫描」后重试');
    }
  }

  function resetScan() {
    resetScanState();
    updateScanStatus('已重置，请从第 1 页重新扫描');
  }

  async function stopAndImport(jsonStr) {
    await stopScan();
    // 清空分页状态：允许重新扫同一张卡（由去重逻辑给出「跳过重复」提示），
    // 否则会一直命中「这一页已扫过」而卡住
    resetScanState();
    let data;
    try { data = JSON.parse(jsonStr); }
    catch (e) { showToast('❌ 数据解析失败'); return; }
    if (!data || !Array.isArray(data.d)) { showToast('❌ 无效数据'); return; }

    let records = buildRecords(data, new Date().toISOString());
    if (records.length === 0) { showToast('❌ 卡内无有效价格'); return; }

    // 去重：同一张报价卡重复扫码不产生重复记录
    let skipped = 0;
    try {
      const existing = await DB.getAll('prices');
      const keys = new Set(existing.map(recordKey));
      const fresh = [];
      for (const r of records) {
        if (keys.has(recordKey(r))) { skipped++; continue; }
        keys.add(recordKey(r));
        fresh.push(r);
      }
      records = fresh;
    } catch (e) { /* 去重失败不阻断导入 */ }

    if (records.length) await DB.bulkPut('prices', records);
    const v = data.v || 1;
    const where = v === 2 ? (data.n || data.r || '') : '旧格式';
    showToast(records.length
      ? `✅ 已导入 ${records.length} 条${where ? ' · ' + where : ''}${skipped ? `，跳过 ${skipped} 条重复` : ''}`
      : `✅ 这 ${skipped} 条报价已导入过，无需重复添加`);
    if (typeof App !== 'undefined') {
      if (App.renderUserPrices) await App.renderUserPrices();
      if (App.renderMarket) await App.renderMarket();
    }
  }

  async function stopScan() {
    scanActive = false;
    if (html5QrScanner) {
      try { await html5QrScanner.stop(); } catch (e) {}
      html5QrScanner = null;
    }
    const modal = document.getElementById('modal-scan-qr');
    if (modal) modal.classList.add('hidden');
  }

  return {
    showShareQR, setShareRegion, renderCurrentPage, startScan, stopScan,
    prevPage, nextPage, resetScan,
    // 以下供测试与后续扩展使用（onScan 可脱离摄像头直接驱动）
    onScan, buildCard, encodePages, decodePages, buildRecords, recordKey, isCrowd, dateOf,
  };
})();
