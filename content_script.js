(() => {
  'use strict';

  const ORIGIN = 'https://findmestore.thinkr.jp';
  const CACHE_VERSION = 2;
  const CACHE_PREFIX = 'findme:v2:';
  const CACHE_MAX_AGE = 7 * 24 * 60 * 60 * 1000;
  const INDEX_KEY = CACHE_PREFIX + 'purchased-index';
  const INDEX_MAX_AGE = 24 * 60 * 60 * 1000;
  const MAX_CONCURRENT = 3;
  const queue = [];
  let active = 0;
  let currentIndex = null;
  let indexBuildPromise = null;
  let defaultVariantId = '';

  function normalizeText(text) {
    return (text || '').replace(/\s+/g, ' ').trim();
  }

  function safeUrl(value, baseUrl, kind) {
    if (!value) return '';
    try {
      const url = new URL(value, baseUrl);
      if (url.protocol !== 'https:' || url.username || url.password) return '';
      if (kind === 'image') {
        if (url.origin !== ORIGIN && url.hostname !== 'cdn.shopify.com') return '';
      } else {
        if (url.origin !== ORIGIN) return '';
        if (kind === 'order' && !/^\/account\/orders\/[^/]+\/?$/.test(url.pathname)) return '';
        if (kind === 'product' && !/\/products\/[^/]+\/?$/.test(url.pathname)) return '';
      }
      url.hash = '';
      if (kind === 'order') {
        url.search = '';
        url.pathname = url.pathname.replace(/\/$/, '');
      }
      return url.href;
    } catch {
      return '';
    }
  }

  function cacheKey(url) {
    return CACHE_PREFIX + url;
  }

  function storageGet(keys) {
    return new Promise((resolve) => {
      try {
        chrome.storage.local.get(keys, (result) => {
          const failed = chrome.runtime && chrome.runtime.lastError;
          resolve(failed ? {} : result || {});
        });
      } catch {
        resolve({});
      }
    });
  }

  function storageSet(values) {
    try {
      chrome.storage.local.set(values, () => { void (chrome.runtime && chrome.runtime.lastError); });
    } catch {
      // Storage being unavailable must not prevent the current result from displaying.
    }
  }

  function cachedProducts(entry, baseUrl) {
    if (!entry || entry.version !== CACHE_VERSION || !Array.isArray(entry.products) || !entry.products.length ||
        !Number.isFinite(entry.cachedAt) || entry.cachedAt > Date.now() ||
        Date.now() - entry.cachedAt > CACHE_MAX_AGE) return null;
    const products = [];
    for (const product of entry.products) {
      if (!product || typeof product.name !== 'string' || !product.name.trim() ||
          typeof product.variant !== 'string' || typeof product.productUrl !== 'string' ||
          typeof product.imageUrl !== 'string') return null;
      const productUrl = safeUrl(product.productUrl, baseUrl, 'product');
      const imageUrl = safeUrl(product.imageUrl, baseUrl, 'image');
      if ((product.productUrl && !productUrl) || (product.imageUrl && !imageUrl)) return null;
      products.push({ name: product.name, variant: product.variant, productUrl, imageUrl });
    }
    return products;
  }

  function saveToCache(order, products) {
    storageSet({ [cacheKey(order.url)]: { version: CACHE_VERSION, cachedAt: Date.now(), products } });
  }

  function productFromCell(cell, row, baseUrl) {
    const links = [...cell.querySelectorAll('a[href*="/products/"]')];
    const link = links.find((anchor) => normalizeText(anchor.textContent)) || null;
    const properties = cell.querySelector('.properties');
    const variant = normalizeText(properties && properties.textContent);
    let name = normalizeText(link && link.textContent);
    if (!name) {
      // Deleted products can remain as plain text in the product column.
      const textCell = cell.cloneNode(true);
      textCell.querySelectorAll('.properties, script, style').forEach((node) => node.remove());
      name = normalizeText(textCell.textContent);
    }
    if (!name) return null;
    const image = row.querySelector('img');
    const imageSource = image && (image.getAttribute('data-src') || image.getAttribute('src'));
    return {
      name,
      variant,
      productUrl: safeUrl(link && link.getAttribute('href'), baseUrl, 'product'),
      imageUrl: safeUrl(imageSource, baseUrl, 'image'),
    };
  }

  function extractProducts(doc, baseUrl) {
    if (doc.querySelector('#customer_login, input[name="customer[password]"]')) {
      throw new Error('authentication');
    }
    const modern = doc.querySelector('.customer.order table.order-details');
    if (modern) {
      const rows = [...modern.querySelectorAll(':scope > tbody > tr')];
      const cells = rows.map((row) => [row, row.querySelector('td[headers~="ColumnProduct"]')]);
      if (rows.length && cells.some(([, cell]) => !cell)) throw new Error('unsupported');
      const products = cells.map(([row, cell]) => productFromCell(cell, row, baseUrl));
      if (products.some((product) => !product)) throw new Error('unsupported');
      return products;
    }

    // Legacy tables must identify both a product and quantity column. Never fall
    // back to product links in the header, recommendations, or the whole document.
    const productLabel = /^(商品|商品名|製品|product|products)$/i;
    const quantityLabel = /^(数量|個数|quantity|qty)$/i;
    const detailRoot = doc.querySelector('main, #MainContent') || doc;
    for (const table of detailRoot.querySelectorAll('table.responsive-table, table#order_details, table.order-details')) {
      if (table.closest('aside, nav, header, footer')) continue;
      const headings = [...table.querySelectorAll('thead th')].map((th) => normalizeText(th.textContent));
      const productIndex = headings.findIndex((heading) => productLabel.test(heading));
      const labelledCell = table.querySelector('td[data-label="商品"], td[data-label="商品名"], td[data-label="Product"]');
      const labelledQuantity = table.querySelector('td[data-label="数量"], td[data-label="個数"], td[data-label="Quantity"], td[data-label="Qty"]');
      if (!((productIndex >= 0 && headings.some((heading) => quantityLabel.test(heading))) ||
          (labelledCell && labelledQuantity))) continue;
      const products = [];
      for (const row of table.querySelectorAll(':scope > tbody > tr')) {
        const cell = row.querySelector('td[data-label="商品"], td[data-label="商品名"], td[data-label="Product"]') || row.cells[productIndex];
        if (!cell) throw new Error('unsupported');
        const product = productFromCell(cell, row, baseUrl);
        if (!product) throw new Error('unsupported');
        products.push(product);
      }
      return products;
    }
    throw new Error('unsupported');
  }

  function createLoadingRow(colspan) {
    const row = document.createElement('tr');
    row.className = 'order-items-row';
    const cell = document.createElement('td');
    cell.className = 'order-items-cell';
    cell.colSpan = colspan;
    row.appendChild(cell);
    showLoading(row);
    return row;
  }

  function showLoading(row) {
    row.className = 'order-items-row order-items-loading';
    const cell = row.querySelector('.order-items-cell');
    cell.replaceChildren();
    const spinner = document.createElement('span');
    spinner.className = 'order-items-spinner';
    const text = document.createElement('span');
    text.className = 'order-items-loading-text';
    text.textContent = '読み込み中...';
    cell.append(spinner, text);
  }

  function updateRow(row, products) {
    row.className = 'order-items-row order-items-loaded';
    const cell = row.querySelector('.order-items-cell');
    cell.replaceChildren();
    if (!products.length) {
      const empty = document.createElement('span');
      empty.className = 'order-items-empty';
      empty.textContent = '商品情報なし';
      cell.appendChild(empty);
      return;
    }
    const list = document.createElement('ul');
    list.className = 'order-items-list';
    for (const product of products) {
      const item = document.createElement('li');
      item.className = 'order-item';
      const inner = document.createElement(product.productUrl ? 'a' : 'span');
      inner.className = 'order-item-inner';
      if (product.productUrl) {
        inner.href = product.productUrl;
        inner.target = '_blank';
        inner.rel = 'noopener noreferrer';
      }
      if (product.imageUrl) {
        const image = document.createElement('img');
        image.className = 'order-item-image';
        image.src = product.imageUrl;
        image.alt = product.name;
        image.loading = 'lazy';
        image.referrerPolicy = 'no-referrer';
        image.addEventListener('error', () => { image.hidden = true; });
        inner.appendChild(image);
      }
      const label = document.createElement('span');
      const name = document.createElement('span');
      name.className = 'order-item-name';
      name.textContent = product.name;
      label.appendChild(name);
      if (product.variant) {
        const variant = document.createElement('span');
        variant.className = 'order-item-variant';
        variant.textContent = product.variant;
        label.appendChild(variant);
      }
      inner.appendChild(label);
      item.appendChild(inner);
      list.appendChild(item);
    }
    cell.appendChild(list);
  }

  function showError(order, reason) {
    order.loadingRow.className = 'order-items-row order-items-error';
    const cell = order.loadingRow.querySelector('.order-items-cell');
    const button = document.createElement('button');
    button.type = 'button';
    button.className = 'order-items-retry';
    button.textContent = reason === 'authentication' ? 'ログインを確認して再試行' :
      reason === 'unsupported' ? '明細を確認できません（再試行）' : '取得失敗（再試行）';
    button.addEventListener('click', () => fetchOrderItems(order));
    cell.replaceChildren(button);
  }

  function drainQueue() {
    while (active < MAX_CONCURRENT && queue.length) {
      const { order, resolve } = queue.shift();
      active++;
      loadOrder(order).finally(() => {
        active--;
        order.pending = false;
        resolve();
        drainQueue();
      });
    }
  }

  function fetchOrderItems(order) {
    if (order.pending) return Promise.resolve();
    order.pending = true;
    showLoading(order.loadingRow);
    return new Promise((resolve) => {
      queue.push({ order, resolve });
      drainQueue();
    });
  }

  async function fetchDocument(url) {
    const controller = new AbortController();
    const timeout = setTimeout(() => controller.abort(), 15000);
    try {
      const response = await fetch(url, { credentials: 'include', signal: controller.signal });
      const finalUrl = new URL(response.url || url);
      if (/^\/account\/login\/?$/.test(finalUrl.pathname) || response.status === 401 || response.status === 403) {
        throw new Error('authentication');
      }
      if (!response.ok) throw new Error('network');
      const html = await response.text();
      const doc = new DOMParser().parseFromString(html, 'text/html');
      if (doc.querySelector('#customer_login, input[name="customer[password]"]')) {
        throw new Error('authentication');
      }
      return { doc, finalUrl };
    } finally {
      clearTimeout(timeout);
    }
  }

  async function fetchOrderProducts(orderUrl) {
    const { doc, finalUrl } = await fetchDocument(orderUrl);
    if (safeUrl(finalUrl.href, orderUrl, 'order') !== orderUrl) throw new Error('unsupported');
    return extractProducts(doc, finalUrl.href);
  }

  async function loadOrder(order) {
    try {
      const products = await fetchOrderProducts(order.url);
      // Empty tables may be a partial response; display them but always refetch.
      if (products.length) saveToCache(order, products);
      updateRow(order.loadingRow, products);
      void mergeIntoStoredIndex(order, products);
    } catch (error) {
      showError(order, error.message);
    }
  }

  // ---- Purchased-products index (powers the 購入済み badges) ----

  function productHandle(productUrl) {
    if (!productUrl) return '';
    try {
      const match = new URL(productUrl).pathname.match(/\/products\/([^/]+)/);
      return match ? decodeURIComponent(match[1]) : '';
    } catch {
      return '';
    }
  }

  function variantIdOf(productUrl) {
    if (!productUrl) return '';
    try {
      return new URL(productUrl).searchParams.get('variant') || '';
    } catch {
      return '';
    }
  }

  function emptyIndex() {
    return { version: CACHE_VERSION, builtAt: 0, complete: false, products: {} };
  }

  function validIndex(entry) {
    if (!entry || entry.version !== CACHE_VERSION || !Number.isFinite(entry.builtAt) ||
        entry.builtAt > Date.now() || typeof entry.complete !== 'boolean' ||
        !entry.products || typeof entry.products !== 'object' || Array.isArray(entry.products)) return null;
    const products = {};
    for (const [handle, item] of Object.entries(entry.products)) {
      if (!item || typeof item.name !== 'string' || !item.variants ||
          typeof item.variants !== 'object' || Array.isArray(item.variants) ||
          !Number.isFinite(item.orderCount) || typeof item.lastDate !== 'string' ||
          typeof item.lastOrderUrl !== 'string') return null;
      const variants = {};
      for (const [variantId, text] of Object.entries(item.variants)) {
        if (!/^\d+$/.test(variantId) || typeof text !== 'string') return null;
        variants[variantId] = text;
      }
      products[handle] = {
        name: item.name,
        variants,
        orderCount: item.orderCount,
        lastDate: item.lastDate,
        lastOrderUrl: item.lastOrderUrl ? safeUrl(item.lastOrderUrl, ORIGIN, 'order') : '',
      };
    }
    return { version: CACHE_VERSION, builtAt: entry.builtAt, complete: entry.complete, products };
  }

  async function loadIndex() {
    const stored = await storageGet([INDEX_KEY]);
    return validIndex(stored[INDEX_KEY]);
  }

  function saveIndex(index) {
    storageSet({ [INDEX_KEY]: index });
  }

  function mergeOrderIntoIndex(index, order, products) {
    const counted = new Set();
    for (const product of products) {
      const handle = productHandle(product.productUrl);
      if (!handle) continue;
      let entry = index.products[handle];
      if (!entry) {
        entry = index.products[handle] = { name: '', variants: {}, orderCount: 0, lastDate: '', lastOrderUrl: '' };
      }
      if (product.name) entry.name = product.name;
      const variantId = variantIdOf(product.productUrl);
      if (variantId && !(variantId in entry.variants)) entry.variants[variantId] = product.variant || '';
      if (variantId && !entry.variants[variantId] && product.variant) entry.variants[variantId] = product.variant;
      if (!counted.has(handle)) {
        counted.add(handle);
        entry.orderCount += 1;
        entry.lastOrderUrl = order.url;
        if (!entry.lastDate && order.date) entry.lastDate = order.date;
      }
    }
  }

  async function mergeIntoStoredIndex(order, products) {
    if (!products || !products.length) return;
    const index = (await loadIndex()) || emptyIndex();
    mergeOrderIntoIndex(index, order, products);
    saveIndex(index);
    currentIndex = index;
  }

  function parseAccountOrders(doc, baseUrl) {
    const orders = [];
    const seen = new Set();
    const rows = doc.querySelectorAll('.customer.account table.order-history tbody > tr, table.responsive-table tbody > tr');
    for (const row of rows) {
      const link = [...row.querySelectorAll('th a[href], td a[href]')].find((anchor) => safeUrl(anchor.getAttribute('href'), baseUrl, 'order'));
      if (!link) continue;
      const url = safeUrl(link.getAttribute('href'), baseUrl, 'order');
      if (!url || seen.has(url)) continue;
      seen.add(url);
      let date = '';
      const cell = link.closest('td, th');
      if (cell && cell.nextElementSibling) date = normalizeText(cell.nextElementSibling.textContent);
      orders.push({ url, date });
    }
    let maxPage = 1;
    doc.querySelectorAll('nav.pagination a[href]').forEach((anchor) => {
      try {
        const page = Number(new URL(anchor.getAttribute('href'), baseUrl).searchParams.get('page'));
        if (Number.isInteger(page) && page > maxPage) maxPage = page;
      } catch {
        // A malformed pagination link must not break the index build.
      }
    });
    return { orders, maxPage };
  }

  function buildPurchasedIndex() {
    if (indexBuildPromise) return indexBuildPromise;
    indexBuildPromise = (async () => {
      const first = await fetchDocument(ORIGIN + '/account');
      const parsed = parseAccountOrders(first.doc, ORIGIN + '/account');
      const orders = [...parsed.orders];
      const seen = new Set(orders.map((order) => order.url));
      for (let page = 2; page <= parsed.maxPage; page++) {
        const pageUrl = ORIGIN + '/account?page=' + page;
        const result = await fetchDocument(pageUrl);
        for (const order of parseAccountOrders(result.doc, pageUrl).orders) {
          if (seen.has(order.url)) continue;
          seen.add(order.url);
          orders.push(order);
        }
      }
      const index = emptyIndex();
      let failures = 0;
      let cursor = 0;
      const workers = Array.from({ length: Math.min(MAX_CONCURRENT, orders.length) }, async () => {
        while (cursor < orders.length) {
          const order = orders[cursor++];
          const cached = await storageGet([cacheKey(order.url)]);
          let products = cachedProducts(cached[cacheKey(order.url)], order.url);
          if (products === null) {
            try {
              products = await fetchOrderProducts(order.url);
              if (products.length) saveToCache(order, products);
            } catch {
              failures++;
              products = null;
            }
          }
          if (products) {
            mergeOrderIntoIndex(index, order, products);
            saveIndex(index);
          }
        }
      });
      await Promise.all(workers);
      index.complete = failures === 0;
      index.builtAt = Date.now();
      saveIndex(index);
      return index;
    })();
    indexBuildPromise.catch(() => { indexBuildPromise = null; });
    return indexBuildPromise;
  }

  // ---- Shop pages: 購入済み badges ----

  function productPageHandle() {
    const match = location.pathname.match(/^\/products\/([^/]+)\/?$/);
    return match ? decodeURIComponent(match[1]) : '';
  }

  function currentVariantId() {
    try {
      return new URL(location.href).searchParams.get('variant') || '';
    } catch {
      return '';
    }
  }

  function badgeListingCards() {
    if (!currentIndex) return;
    const stamp = String(currentIndex.builtAt);
    for (const anchor of document.querySelectorAll('h3 a[href*="/products/"]')) {
      if (anchor.dataset.findmeChecked === stamp) continue;
      anchor.dataset.findmeChecked = stamp;
      if (anchor.closest('.order-items-row')) continue;
      const url = safeUrl(anchor.getAttribute('href'), location.href, 'product');
      if (!url) continue;
      const handle = productHandle(url);
      if (!handle || !currentIndex.products[handle]) continue;
      const tag = document.createElement('span');
      tag.className = 'findme-purchased-tag';
      tag.textContent = '購入済み';
      const heading = anchor.closest('h3');
      if (heading) heading.after(tag);
      else anchor.after(tag);
    }
  }

  let cardObserver = null;
  function observeCards() {
    if (cardObserver || !document.documentElement) return;
    let scheduled = false;
    cardObserver = new MutationObserver(() => {
      if (scheduled) return;
      scheduled = true;
      setTimeout(() => { scheduled = false; badgeListingCards(); }, 300);
    });
    cardObserver.observe(document.documentElement, { childList: true, subtree: true });
  }

  function ensureProductBadge() {
    const existing = document.querySelector('.findme-purchase-badge');
    if (existing) return existing;
    const heading = document.querySelector('main h1') || document.querySelector('h1');
    if (!heading) return null;
    const badge = document.createElement('div');
    badge.className = 'findme-purchase-badge';
    heading.after(badge);
    return badge;
  }

  function renderProductBadge(state) {
    const handle = productPageHandle();
    if (!handle) return;
    const badge = ensureProductBadge();
    if (!badge) return;
    const entry = currentIndex && currentIndex.products[handle];
    badge.replaceChildren();
    const label = document.createElement('span');
    label.className = 'findme-purchase-badge-label';
    if (!entry) {
      if (state === 'ready' && currentIndex && currentIndex.complete) {
        badge.className = 'findme-purchase-badge findme-badge-none';
        label.textContent = '購入履歴なし';
      } else if (state === 'loading') {
        badge.className = 'findme-purchase-badge findme-badge-loading';
        label.textContent = '購入履歴を確認中…';
      } else {
        badge.className = 'findme-purchase-badge findme-badge-unknown';
        label.textContent = '購入履歴を確認できませんでした';
      }
      badge.appendChild(label);
      return;
    }
    const variantId = currentVariantId() || defaultVariantId;
    const thisVariant = Boolean(variantId) && Object.prototype.hasOwnProperty.call(entry.variants, variantId);
    badge.className = 'findme-purchase-badge ' + (thisVariant ? 'findme-badge-bought' : 'findme-badge-bought-other');
    label.textContent = thisVariant ? '購入済み（このバリエーション）' : '購入済み';
    badge.appendChild(label);
    const parts = [];
    if (!thisVariant) {
      const texts = [...new Set(Object.values(entry.variants).filter(Boolean))];
      if (texts.length) parts.push('購入したバリエーション: ' + texts.join(' / '));
    }
    if (entry.orderCount) parts.push('注文' + entry.orderCount + '件');
    if (entry.lastDate) parts.push(entry.lastDate);
    if (parts.length) {
      const meta = document.createElement('span');
      meta.className = 'findme-purchase-badge-meta';
      meta.textContent = parts.join('・');
      badge.appendChild(meta);
    }
  }

  async function loadProductJson(handle) {
    try {
      const response = await fetch(ORIGIN + '/products/' + encodeURIComponent(handle) + '.js', { credentials: 'include' });
      if (!response.ok) return;
      const data = await response.json();
      if (data && Array.isArray(data.variants) && data.variants.length) {
        const first = data.variants.find((variant) => variant && variant.available) || data.variants[0];
        if (first && Number.isFinite(first.id)) defaultVariantId = String(first.id);
      }
    } catch {
      // Without the JSON the badge simply stays at product level.
    }
  }

  function watchVariantChanges() {
    let last = currentVariantId();
    setInterval(() => {
      const now = currentVariantId();
      if (now !== last) {
        last = now;
        renderProductBadge(currentIndex ? 'ready' : 'loading');
      }
    }, 700);
  }

  async function initShopPages() {
    const handle = productPageHandle();
    currentIndex = await loadIndex();
    const fresh = Boolean(currentIndex && currentIndex.complete && Date.now() - currentIndex.builtAt <= INDEX_MAX_AGE);
    if (handle) {
      renderProductBadge(fresh ? 'ready' : 'loading');
      watchVariantChanges();
      if (!currentVariantId()) {
        void loadProductJson(handle).then(() => renderProductBadge(fresh ? 'ready' : 'loading'));
      }
    }
    badgeListingCards();
    observeCards();
    if (fresh) return;
    try {
      currentIndex = await buildPurchasedIndex();
      if (handle) renderProductBadge('ready');
      badgeListingCards();
    } catch {
      if (handle) renderProductBadge('unknown');
    }
  }

  // ---- Account page: order list enhancement (existing feature) ----

  async function initAccountPage() {
    const orders = [];
    const rows = document.querySelectorAll('.customer.account table.order-history tbody > tr, table.responsive-table tbody > tr');
    for (const row of rows) {
      if (row.classList.contains('order-items-row') || row.hasAttribute('data-findme-items')) continue;
      const link = [...row.querySelectorAll('th a[href], td a[href]')].find((anchor) => safeUrl(anchor.getAttribute('href'), location.href, 'order'));
      if (!link) continue;
      const url = safeUrl(link.getAttribute('href'), location.href, 'order');
      let date = '';
      const cell = link.closest('td, th');
      if (cell && cell.nextElementSibling) date = normalizeText(cell.nextElementSibling.textContent);
      row.setAttribute('data-findme-items', 'v2');
      const loadingRow = createLoadingRow(row.cells.length || 5);
      row.after(loadingRow);
      orders.push({ url, date, loadingRow, pending: false });
    }
    if (!orders.length) return;
    const cached = await storageGet(orders.map((order) => cacheKey(order.url)));
    await Promise.all(orders.map((order) => {
      const products = cachedProducts(cached[cacheKey(order.url)], order.url);
      if (products !== null) {
        updateRow(order.loadingRow, products);
        void mergeIntoStoredIndex(order, products);
        return Promise.resolve();
      }
      return fetchOrderItems(order);
    }));
  }

  async function init() {
    if (location.origin !== ORIGIN) return;
    if (/^\/account\/?$/.test(location.pathname)) {
      await initAccountPage();
      return;
    }
    if (/^\/account(\/|$)/.test(location.pathname)) return;
    await initShopPages();
  }

  void init();
})();
