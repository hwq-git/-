/**
 * 浏览器端 OCR 与报价表解析（M2: C+D 拍照录入链路）
 *
 * 引擎：@gutenye/ocr-browser（PP-OCRv4 / onnxruntime-web），模型经 CDN 按需加载，
 *       首次约 15MB，之后由 Service Worker 运行时缓存，可离线使用。
 * 合规：只处理用户自己拍摄/持有的报价单图片，不爬取站方付费报价图。
 * 原则：低置信度一律标记待确认；OCR 结果只是草稿，人工确认后才写入价格库。
 */
const OCR = (() => {
  const CDN = 'https://cdn.jsdelivr.net/npm';
  const ORT_VER = '1.30.0';
  const BROWSER_VER = '1.4.9';
  const MODELS_VER = '1.2.2';
  const MODELS = {
    detectionPath: `${CDN}/@gutenye/ocr-models@${MODELS_VER}/ch_PP-OCRv4_det_infer.onnx`,
    recognitionPath: `${CDN}/@gutenye/ocr-models@${MODELS_VER}/ch_PP-OCRv4_rec_infer.onnx`,
    dictionaryPath: `${CDN}/@gutenye/ocr-models@${MODELS_VER}/ppocr_keys_v1.txt`,
  };
  const LOW_CONFIDENCE = 0.75;

  let engine = null;
  let engineError = null;
  let loading = null;

  // 常见地理词，用于从报价行里提取地区（与 M1 的严格分类口径保持一致）
  const REGION_WORDS = (
    '北京 天津 上海 重庆 河北 山西 辽宁 吉林 黑龙江 江苏 浙江 安徽 福建 江西 山东 河南 ' +
    '湖北 湖南 广东 海南 四川 贵州 云南 陕西 甘肃 青海 内蒙古 广西 西藏 宁夏 新疆 ' +
    '佛山 清远 临沂 保定 苏州 杭州 成都 绵阳 无锡 洛阳 台州 贵阳 芜湖 嘉峪关 济源 江浙沪 华东 华南 华北'
  ).split(' ');

  const HEADER_WORDS = /(品名|名称|规格|收购价|卖出价|价格|地区|日期|涨跌|备注|单位|报价|行情|序号|合计|平均)/;

  function status() {
    return {
      loaded: !!engine,
      engine: engine ? 'PP-OCRv4 · onnxruntime-web' : null,
      error: engineError,
      models: MODELS,
      lowConfidence: LOW_CONFIDENCE,
      modelSizeHint: '约 15MB（首次需联网）',
    };
  }

  /** 按需初始化引擎；失败时记录原因，由 UI 降级为手动填写草稿 */
  async function init(onProgress = () => {}) {
    if (engine) return engine;
    if (loading) return loading;
    loading = (async () => {
      try {
        onProgress('加载推理引擎...');
        // 与 @gutenye/ocr-browser/+esm 内部引用同一 URL，模块实例共享
        const ort = await import(`${CDN}/onnxruntime-web@${ORT_VER}/+esm`);
        if (ort.env && ort.env.wasm) {
          ort.env.wasm.wasmPaths = `${CDN}/onnxruntime-web@${ORT_VER}/dist/`;
          if ('numThreads' in ort.env.wasm) ort.env.wasm.numThreads = 1; // 无需 cross-origin isolation
        }
        onProgress('加载 OCR 模块...');
        const mod = await import(`${CDN}/@gutenye/ocr-browser@${BROWSER_VER}/+esm`);
        onProgress('加载中文模型（约 15MB，首次需联网）...');
        engine = await mod.default.create({ models: MODELS, recognitionThreshold: 0.5 });
        engineError = null;
        return engine;
      } catch (e) {
        engineError = String((e && e.message) || e);
        throw e;
      } finally {
        loading = null;
      }
    })();
    return loading;
  }

  /** File/Blob/URL → onnxruntime 可直接消费的 imageData */
  async function toImageData(src) {
    const isObjectUrl = typeof src !== 'string';
    const url = isObjectUrl ? URL.createObjectURL(src) : src;
    try {
      const img = new Image();
      img.src = url;
      await img.decode();
      const maxSide = 1600;
      const scale = Math.min(1, maxSide / Math.max(img.naturalWidth, img.naturalHeight));
      const w = Math.max(1, Math.round(img.naturalWidth * scale));
      const h = Math.max(1, Math.round(img.naturalHeight * scale));
      const canvas = document.createElement('canvas');
      canvas.width = w;
      canvas.height = h;
      const ctx = canvas.getContext('2d', { willReadFrequently: true });
      ctx.drawImage(img, 0, 0, w, h);
      return { data: ctx.getImageData(0, 0, w, h).data, width: w, height: h };
    } finally {
      if (isObjectUrl) URL.revokeObjectURL(url);
    }
  }

  /** 识别图片，返回带置信度与位置的文本行 */
  async function recognize(src, onProgress = () => {}) {
    const e = await init(onProgress);
    onProgress('正在识别文字...');
    const image = await toImageData(src);
    const res = await e.detect(image);
    const texts = mapTextLines(res.texts);
    return { texts, width: image.width, height: image.height };
  }

  /** 统一 OCR 引擎返回的文本行格式（纯函数，便于测试） */
  function mapTextLines(lines) {
    // 兼容两种返回格式：
    // 文档 {text, score, frame:{top,left,width,height}}
    // 实际 1.4.9 {text, mean, box:[[x,y]×4]}（mean 为识别置信度，box 为四点外接框）
    return (lines || []).map(t => ({
      text: String((t && t.text) || '').trim(),
      score: typeof (t && (t.score ?? t.mean)) === 'number' ? (t.score ?? t.mean) : 0,
      frame: normalizeFrame((t && (t.frame || t.box)) || null),
    })).filter(t => t.text);
  }

  function normalizeFrame(f) {
    if (!f) return { top: 0, left: 0, width: 0, height: 0 };
    if (Array.isArray(f)) {
      if (f.length && Array.isArray(f[0])) {
        // 四点框 [[x,y],[x,y],[x,y],[x,y]] → 轴对齐矩形
        const xs = f.map(p => Number(p[0]) || 0);
        const ys = f.map(p => Number(p[1]) || 0);
        const left = Math.min.apply(null, xs);
        const top = Math.min.apply(null, ys);
        return { top, left, width: Math.max.apply(null, xs) - left, height: Math.max.apply(null, ys) - top };
      }
      return { top: f[0] || 0, left: f[1] || 0, width: f[2] || 0, height: f[3] || 0 };
    }
    return {
      top: Number((f && (f.top ?? f.y)) || 0),
      left: Number((f && (f.left ?? f.x)) || 0),
      width: Number((f && f.width) || 0),
      height: Number((f && f.height) || 0),
    };
  }

  const pad2 = (v) => String(v).padStart(2, '0');
  const round2 = (v) => Math.round(Number(v) * 100) / 100;

  function isHeader(text) {
    const t = String(text || '').trim();
    return HEADER_WORDS.test(t) && t.length <= 20;
  }

  function findRegion(text) {
    const t = String(text || '');
    for (const r of REGION_WORDS) if (t.includes(r)) return r;
    return '';
  }

  function guessCategory(text, categories) {
    const t = String(text || '').replace(/\s/g, '');
    if (!t || !Array.isArray(categories)) return null;
    let best = null;
    for (const c of categories) {
      const n = String(c.name || '').replace(/\s/g, '');
      if (!n) continue;
      if (t.includes(n) || n.includes(t)) {
        if (!best || n.length > best.name.length) best = c;
      }
    }
    return best;
  }

  /**
   * 把带位置的文本行还原成报价草稿行（纯函数，便于单元测试）。
   * 每行输出：品名/品类/收购价/卖出价/地区/日期 + 置信度 + needs_review。
   */
  function parseQuoteTable(texts, opts = {}) {
    const lowConf = opts.lowConfidence ?? LOW_CONFIDENCE;
    const categories = opts.categories || [];
    const defaultDate = opts.defaultDate || '';
    if (!Array.isArray(texts) || !texts.length) return [];

    const items = texts.slice().sort((a, b) =>
      (a.frame.top - b.frame.top) || (a.frame.left - b.frame.left));

    // 按 top 聚类成行
    const rows = [];
    let cur = null;
    for (const it of items) {
      const tol = Math.max(8, (it.frame.height || 20) * 0.6);
      if (!cur || Math.abs(it.frame.top - cur.top) > tol) {
        cur = { top: it.frame.top, cells: [] };
        rows.push(cur);
      }
      cur.cells.push(it);
    }
    rows.forEach(r => r.cells.sort((a, b) => a.frame.left - b.frame.left));

    const stamp = Date.now();
    const drafts = [];
    for (let i = 0; i < rows.length; i++) {
      const cells = rows[i].cells;
      const joined = cells.map(c => c.text).join(' ');
      if (isHeader(joined)) continue;
      const conf = Math.min.apply(null, cells.map(c => c.score || 0));

      // 数字候选（价格）
      const nums = [];
      for (const c of cells) {
        const m = c.text.replace(/[,，]/g, '').match(/\d{2,7}(?:\.\d+)?/g);
        if (m) m.forEach(v => nums.push({ v: parseFloat(v), score: c.score }));
      }
      const prices = nums.filter(n => n.v >= 10 && n.v <= 500000).sort((a, b) => a.v - b.v);

      // 日期
      const dm = joined.match(/(20\d{2})[-/年.](\d{1,2})[-/月.](\d{1,2})/);
      const date = dm ? `${dm[1]}-${pad2(dm[2])}-${pad2(dm[3])}` : defaultDate;

      // 品名：优先含中文/字母、非纯数字、非表头的单元格
      const nameCell = cells.find(c =>
        /[\u4e00-\u9fa5A-Za-z]/.test(c.text) &&
        !/^\d/.test(c.text) && !isHeader(c.text) && !/(20\d{2})/.test(c.text));
      const name = nameCell ? nameCell.text.replace(/[（(].*?[)）]/g, '').trim() : '';
      if (!name && prices.length === 0) continue;

      const cat = guessCategory(name || joined, categories);
      drafts.push({
        id: `ocr_${stamp}_${i}`,
        name,
        category_id: cat ? cat.id : '',
        buy_price: prices.length ? prices[0].v : '',
        sell_price: prices.length > 1 ? prices[prices.length - 1].v : '',
        region: findRegion(joined),
        date,
        raw_text: joined.slice(0, 200),
        confidence: round2(conf),
        needs_review: conf < lowConf || !cat || !prices.length,
        source_type: 'crowd',
      });
    }
    return drafts;
  }

  /** 引擎不可用时的降级：生成空白草稿，保证拍照录入链路仍可用 */
  function blankDrafts(count = 3, defaultDate = '') {
    const stamp = Date.now();
    return Array.from({ length: count }, (_, i) => ({
      id: `ocr_${stamp}_${i}`,
      name: '', category_id: '', buy_price: '', sell_price: '',
      region: '', date: defaultDate, raw_text: '',
      confidence: 0, needs_review: true, source_type: 'crowd',
    }));
  }

  /**
   * 可选视觉模型兜底：用户自填 OpenAI 兼容接口与密钥，密钥只存本机 IndexedDB。
   * 返回同样结构的草稿（一律 needs_review，仍需人工确认）。
   */
  async function recognizeWithVLM(dataUrl, cfg, onProgress = () => {}) {
    if (!cfg || !cfg.endpoint || !cfg.apiKey) throw new Error('请填写视觉模型接口地址与密钥');
    onProgress('调用视觉模型解析...');
    const endpoint = String(cfg.endpoint).replace(/\/+$/, '');
    const url = /\/chat\/completions$/.test(endpoint) ? endpoint : `${endpoint}/v1/chat/completions`;
    const resp = await fetch(url, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', 'Authorization': `Bearer ${cfg.apiKey}` },
      body: JSON.stringify({
        model: cfg.model || 'gpt-4o-mini',
        temperature: 0,
        messages: [{
          role: 'user',
          content: [
            { type: 'text', text: '这是一张废品回收报价单图片。请逐行提取表格，输出 JSON 数组，每项含 name(品名), buy_price(收购价数字), sell_price(卖出价数字), region(地区), date(YYYY-MM-DD)。只输出 JSON，不要解释。' },
            { type: 'image_url', image_url: { url: dataUrl } },
          ],
        }],
      }),
    });
    if (!resp.ok) throw new Error(`视觉模型接口 HTTP ${resp.status}`);
    const data = await resp.json();
    let text = String((data.choices && data.choices[0] && data.choices[0].message && data.choices[0].message.content) || '[]');
    text = text.replace(/^```(?:json)?\s*/i, '').replace(/```\s*$/, '').trim();
    const arr = JSON.parse(text);
    if (!Array.isArray(arr)) throw new Error('视觉模型返回格式不是数组');
    const stamp = Date.now();
    return arr.map((r, i) => ({
      id: `vlm_${stamp}_${i}`,
      name: String(r.name || ''),
      category_id: guessCategory(r.name, cfg.categories || []) ? guessCategory(r.name, cfg.categories || []).id : '',
      buy_price: r.buy_price === undefined || r.buy_price === null ? '' : Number(r.buy_price) || '',
      sell_price: r.sell_price === undefined || r.sell_price === null ? '' : Number(r.sell_price) || '',
      region: String(r.region || ''),
      date: String(r.date || ''),
      raw_text: '视觉模型解析',
      confidence: 0.8,
      needs_review: true,
      source_type: 'crowd',
    }));
  }

  return {
    init, status, recognize, mapTextLines, parseQuoteTable, blankDrafts,
    recognizeWithVLM, LOW_CONFIDENCE, MODELS,
  };
})();
