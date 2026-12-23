/**
 * 本地数据库层 - IndexedDB 封装
 * 替代 SQLite，实现完全离线的数据存储
 */
const DB = (() => {
  const DB_NAME = 'feipin_db';
  const DB_VERSION = 2;
  let dbInstance = null;

  const STORES = {
    categories: { keyPath: 'id', indexes: ['parent_id', 'sort_order'] },
    prices: { keyPath: 'id', indexes: ['category_id', 'source', 'recorded_at', 'region_code'] },
    crawler_configs: { keyPath: 'id', indexes: ['enabled'] },
    crawl_logs: { keyPath: 'id', indexes: ['crawled_at', 'website_name'] },
    ledger: { keyPath: 'id', indexes: ['type', 'category_id', 'recorded_at'] },
    alerts: { keyPath: 'id', indexes: ['is_active', 'category_id'] },
    regions: { keyPath: 'id', indexes: ['parent_id', 'level'] },
    favorites: { keyPath: 'id' },
    settings: { keyPath: 'key' },
    // M2: OCR 草稿与原图（原图只在人工确认后用于溯源，不上传任何服务器）
    ocr_drafts: { keyPath: 'id', indexes: ['created_at'] },
    ocr_images: { keyPath: 'id' },
  };

  function init() {
    return new Promise((resolve, reject) => {
      const req = indexedDB.open(DB_NAME, DB_VERSION);
      req.onerror = () => reject(req.error);
      req.onsuccess = () => { dbInstance = req.result; resolve(dbInstance); };
      req.onupgradeneeded = (e) => {
        const db = e.target.result;
        for (const [name, config] of Object.entries(STORES)) {
          if (!db.objectStoreNames.contains(name)) {
            const store = db.createObjectStore(name, { keyPath: config.keyPath });
            (config.indexes || []).forEach(idx => {
              store.createIndex(idx, idx, { unique: false });
            });
          }
        }
      };
    });
  }

  function getDB() {
    if (!dbInstance) throw new Error('DB not initialized. Call DB.init() first.');
    return dbInstance;
  }

  // M0 统一数据层：所有价格记录带来源类型、地区类型、置信度与溯源字段
  function normalizePriceRecord(item) {
    const defaults = {
      source_type: (item.source === 'user' || item.source === 'share') ? 'crowd' : 'api_meta',
      region_kind: 'geo',
      confidence: 1,
      raw_ref: null,
      needs_review: false,
    };
    return { ...defaults, ...item };
  }

  // 通用：批量写入
  function bulkPut(storeName, items) {
    return new Promise((resolve, reject) => {
      const db = getDB();
      const tx = db.transaction(storeName, 'readwrite');
      const store = tx.objectStore(storeName);
      let count = 0;
      const total = items.length;
      items.forEach(item => {
        try { store.put(storeName === 'prices' ? normalizePriceRecord(item) : item); count++; }
        catch (e) { console.warn('[DB] put error:', e); }
      });
      tx.oncomplete = () => resolve(count);
      tx.onerror = () => reject(tx.error || new Error('Transaction error'));
      tx.onabort = () => reject(new Error('Transaction aborted'));
    });
  }

  // 通用：获取全部
  function getAll(storeName) {
    return new Promise((resolve, reject) => {
      const db = getDB();
      const tx = db.transaction(storeName, 'readonly');
      const store = tx.objectStore(storeName);
      const req = store.getAll();
      req.onsuccess = () => resolve(req.result || []);
      req.onerror = () => reject(req.error);
    });
  }

  // 通用：按主键获取
  function get(storeName, key) {
    return new Promise((resolve, reject) => {
      const db = getDB();
      const tx = db.transaction(storeName, 'readonly');
      const req = tx.objectStore(storeName).get(key);
      req.onsuccess = () => resolve(req.result);
      req.onerror = () => reject(req.error);
    });
  }

  // 通用：写入单条
  function put(storeName, item) {
    return new Promise((resolve, reject) => {
      const db = getDB();
      const tx = db.transaction(storeName, 'readwrite');
      const req = tx.objectStore(storeName).put(
        storeName === 'prices' ? normalizePriceRecord(item) : item
      );
      req.onsuccess = () => resolve(item);
      req.onerror = () => reject(req.error);
    });
  }

  // 通用：删除
  function deleteItem(storeName, key) {
    return new Promise((resolve, reject) => {
      const db = getDB();
      const tx = db.transaction(storeName, 'readwrite');
      const req = tx.objectStore(storeName).delete(key);
      req.onsuccess = () => resolve(true);
      req.onerror = () => reject(req.error);
    });
  }

  // 通用：按索引查询
  function getByIndex(storeName, indexName, value) {
    return new Promise((resolve, reject) => {
      const db = getDB();
      const tx = db.transaction(storeName, 'readonly');
      const index = tx.objectStore(storeName).index(indexName);
      const req = index.getAll(value);
      req.onsuccess = () => resolve(req.result || []);
      req.onerror = () => reject(req.error);
    });
  }

  // 清空某个 store
  function clear(storeName) {
    return new Promise((resolve, reject) => {
      const db = getDB();
      const tx = db.transaction(storeName, 'readwrite');
      const req = tx.objectStore(storeName).clear();
      req.onsuccess = () => resolve(true);
      req.onerror = () => reject(req.error);
    });
  }

  // M2: 行情基准默认排除众包/手动成交价，避免"我的实际成交价"被当成行情价展示
  function isBenchmark(p, includeCrowd) {
    return includeCrowd || p.source_type !== 'crowd';
  }

  // 获取某品类最新价格（opts.includeCrowd 可显式包含众包价）
  async function getLatestPrice(categoryId, regionCode = 'default', opts = {}) {
    const all = await getByIndex('prices', 'category_id', categoryId);
    const filtered = all.filter(p => p.region_code === regionCode && isBenchmark(p, opts.includeCrowd === true));
    if (filtered.length === 0) return null;
    filtered.sort((a, b) => new Date(b.recorded_at) - new Date(a.recorded_at));
    return filtered[0];
  }

  // 获取某品类历史价格
  async function getPriceHistory(categoryId, days = 30, regionCode = 'default', opts = {}) {
    const all = await getByIndex('prices', 'category_id', categoryId);
    const filtered = all.filter(p => p.region_code === regionCode && isBenchmark(p, opts.includeCrowd === true));
    const cutoff = new Date();
    cutoff.setDate(cutoff.getDate() - days);
    return filtered
      .filter(p => new Date(p.recorded_at) >= cutoff)
      .sort((a, b) => new Date(a.recorded_at) - new Date(b.recorded_at));
  }

  // 设置项
  async function getSetting(key, defaultValue = null) {
    const result = await get('settings', key);
    return result ? result.value : defaultValue;
  }

  async function setSetting(key, value) {
    return put('settings', { key, value });
  }

  return {
    init, bulkPut, getAll, get, put, deleteItem, getByIndex, clear,
    getLatestPrice, getPriceHistory, getSetting, setSetting,
    normalizePriceRecord, STORES
  };
})();
