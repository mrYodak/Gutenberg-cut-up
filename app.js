(() => {
  'use strict';

  const API_BASE = 'https://datasets-server.huggingface.co';
  const DATASET_ENCODED = 'manu%2Fproject_gutenberg';
  const CONFIG = 'default';
  const SPLIT = 'en';

  const DEFAULT_ROW_COUNT = 61300;
  const MAX_RETRIES = 3;
  const MAX_AUTO_REROLLS = 12;
  const MIN_BOOK_WORDS = 500;
  const TARGET_WORDS_PER_PAGE = 250;
  const MIN_CHUNK_BOUND = 1;
  const MAX_CHUNK_BOUND = 6;

  // Auto-reroll filter for reference noise in book titles
  const REFERENCE_NOISE_RE =
    /\b(?:dictionar(?:y|ies)|catalog(?:ue)?s?|index(?:es|ing)?|indices|encyclop(?:ae|æ|e)dias?)\b/i;

  const state = {
    totalRows: DEFAULT_ROW_COUNT,
    sizeLoaded: false,
    minChunk: 2,
    maxChunk: 5,
    viewMode: 'cutup', // 'cutup' | 'original'
    loading: false,
    book: null, // { id, numericId, title, author, totalWords, pages: [{ paragraphs, words }] }
    pageIndex: 0,
    currentChunks: [], // [{ text, wordCount }]
    cutParagraphs: [], // array of chunk arrays for readable cut-up layout
    activeController: null,
    copyTimer: null,
  };

  // DOM elements
  const el = {
    corpusStatus: document.getElementById('corpus-status'),
    btnRecut: document.getElementById('btn-recut'),
    btnAnotherPage: document.getElementById('btn-another-page'),
    btnNewBook: document.getElementById('btn-new-book'),
    minDec: document.getElementById('min-dec'),
    minInc: document.getElementById('min-inc'),
    maxDec: document.getElementById('max-dec'),
    maxInc: document.getElementById('max-inc'),
    minVal: document.getElementById('min-val'),
    maxVal: document.getElementById('max-val'),
    chunkSummary: document.getElementById('chunk-summary'),
    btnViewCutup: document.getElementById('btn-view-cutup'),
    btnViewOriginal: document.getElementById('btn-view-original'),
    sheet: document.getElementById('sheet'),
    metaId: document.getElementById('meta-id'),
    modeStamp: document.getElementById('mode-stamp'),
    metaPage: document.getElementById('meta-page'),
    metaTitle: document.getElementById('meta-title'),
    metaAuthor: document.getElementById('meta-author'),
    statusPanel: document.getElementById('status-panel'),
    statusMessage: document.getElementById('status-message'),
    btnRetry: document.getElementById('btn-retry'),
    pageText: document.getElementById('page-text'),
    sheetStats: document.getElementById('sheet-stats'),
    btnCopy: document.getElementById('btn-copy'),
  };

  /* ------------------------------------------------------------------
   * Utilities
   * ------------------------------------------------------------------ */

  function randomInt(min, max) {
    return Math.floor(Math.random() * (max - min + 1)) + min;
  }

  function delay(ms, signal) {
    return new Promise((resolve, reject) => {
      if (signal?.aborted) {
        reject(new DOMException('Aborted', 'AbortError'));
        return;
      }
      const timer = setTimeout(() => {
        signal?.removeEventListener('abort', onAbort);
        resolve();
      }, ms);
      function onAbort() {
        clearTimeout(timer);
        reject(new DOMException('Aborted', 'AbortError'));
      }
      signal?.addEventListener('abort', onAbort, { once: true });
    });
  }

  function formatNumber(n) {
    return Number(n).toLocaleString('en-US');
  }

  function chunkLabel() {
    if (state.minChunk === state.maxChunk) {
      return `${state.minChunk} ${state.minChunk === 1 ? 'word' : 'words'}`;
    }
    return `${state.minChunk}–${state.maxChunk} words`;
  }

  /* ------------------------------------------------------------------
   * API Layer (with up to 3 retries on 503 / transient / network errors)
   * ------------------------------------------------------------------ */

  async function fetchJsonWithRetry(url, { signal, onRetry } = {}) {
    let lastError = null;

    for (let attempt = 0; attempt <= MAX_RETRIES; attempt++) {
      if (signal?.aborted) {
        throw new DOMException('Aborted', 'AbortError');
      }

      try {
        const res = await fetch(url, {
          signal,
          headers: { Accept: 'application/json' },
        });

        if (res.ok) {
          return await res.json();
        }

        const retryable = res.status === 503 || res.status === 502 || res.status === 504 || res.status === 429;
        lastError = new Error(`HTTP ${res.status} ${res.statusText || ''}`.trim());
        lastError.nonRetryable = !retryable;

        if (!retryable || attempt === MAX_RETRIES) {
          throw lastError;
        }

        const backoffMs = 600 * Math.pow(2, attempt);
        onRetry?.(attempt + 1, MAX_RETRIES, res.status);
        await delay(backoffMs, signal);
      } catch (err) {
        if (err.name === 'AbortError' || err.nonRetryable) {
          throw err;
        }
        lastError = err;
        if (attempt === MAX_RETRIES) {
          throw lastError;
        }
        const backoffMs = 600 * Math.pow(2, attempt);
        onRetry?.(attempt + 1, MAX_RETRIES, null);
        await delay(backoffMs, signal);
      }
    }

    throw lastError || new Error('Request failed');
  }

  async function fetchDatasetSize(signal) {
    const url = `${API_BASE}/size?dataset=${DATASET_ENCODED}`;
    try {
      const data = await fetchJsonWithRetry(url, { signal });
      const splits = data?.size?.splits;
      if (Array.isArray(splits)) {
        const match = splits.find((s) => s.config === CONFIG && s.split === SPLIT);
        if (match && Number.isInteger(match.num_rows) && match.num_rows > 0) {
          state.totalRows = match.num_rows;
          state.sizeLoaded = true;
          el.corpusStatus.textContent = `${formatNumber(state.totalRows)} English books`;
          return state.totalRows;
        }
      }
    } catch (err) {
      if (err.name === 'AbortError') throw err;
      // Gracefully fall back to default row count
    }

    state.totalRows = DEFAULT_ROW_COUNT;
    state.sizeLoaded = true;
    el.corpusStatus.textContent = `~${formatNumber(state.totalRows)} English books`;
    return state.totalRows;
  }

  async function fetchBookAtOffset(offset, signal) {
    const url =
      `${API_BASE}/rows?dataset=${DATASET_ENCODED}` +
      `&config=${CONFIG}&split=${SPLIT}&offset=${offset}&length=1`;

    const data = await fetchJsonWithRetry(url, {
      signal,
      onRetry: (retryNum, maxRetries, status) => {
        const reason = status ? `server returned ${status}` : 'network hiccup';
        setStatus(`Archive busy (${reason}) — retrying (${retryNum}/${maxRetries})…`);
      },
    });

    if (Number.isInteger(data?.num_rows_total) && data.num_rows_total > 0) {
      state.totalRows = data.num_rows_total;
      el.corpusStatus.textContent = `${formatNumber(state.totalRows)} English books`;
    }

    const entry = data?.rows?.[0];
    if (!entry || !entry.row) {
      throw new Error('Dataset returned an empty row.');
    }

    return {
      rowIdx: entry.row_idx,
      id: entry.row.id != null ? String(entry.row.id).trim() : String(offset),
      text: typeof entry.row.text === 'string' ? entry.row.text : '',
      truncated: Array.isArray(entry.truncated_cells) && entry.truncated_cells.includes('text'),
    };
  }

  /* ------------------------------------------------------------------
   * Project Gutenberg Parsing & Pagination
   * ------------------------------------------------------------------ */

  function extractHeaderField(headerLines, fieldName) {
    const fieldRe = new RegExp(`^\\s*${fieldName}\\s*:\\s*(.*)$`, 'i');
    const anyFieldRe = /^\s*[A-Za-z][A-Za-z0-9 _-]{1,32}\s*:/;

    for (let i = 0; i < headerLines.length; i++) {
      const match = headerLines[i].match(fieldRe);
      if (!match) continue;

      const parts = [];
      const first = match[1].trim();
      if (first) parts.push(first);

      // Collect indented continuation lines belonging to multi-line Title/Author fields
      for (let j = i + 1; j < headerLines.length; j++) {
        const nextLine = headerLines[j];
        if (!nextLine.trim()) break;
        if (!/^[ \t]+/.test(nextLine)) break;
        if (anyFieldRe.test(nextLine)) break;
        parts.push(nextLine.trim());
      }

      const value = parts.join(' ').replace(/\s+/g, ' ').trim();
      if (value) return value;
    }

    return null;
  }

  function parseGutenbergBook(rawId, rawText, isTruncated = false) {
    const normalized = rawText.replace(/\r\n?/g, '\n');

    // Locate *** START OF ... *** and *** END OF ... ***
    const startMatch = normalized.match(/\*{2,}\s*START\s+OF/i);
    let headerText = '';
    let bodyText = normalized;

    if (startMatch && typeof startMatch.index === 'number') {
      headerText = normalized.slice(0, startMatch.index);

      // Advance past the closing *** (even if wrapped onto the next line) or end of marker line
      const markerStart = startMatch.index + startMatch[0].length;
      const searchWindow = normalized.slice(markerStart, markerStart + 300);
      const closingStars = searchWindow.match(/\*{2,}/);
      let bodyStart;

      if (closingStars && typeof closingStars.index === 'number') {
        bodyStart = markerStart + closingStars.index + closingStars[0].length;
        // Skip rest of that marker line if only spaces/punctuation remain before newline
        const nextNewline = normalized.indexOf('\n', bodyStart);
        if (nextNewline !== -1 && nextNewline - bodyStart < 80) {
          const tail = normalized.slice(bodyStart, nextNewline).trim();
          if (tail.length === 0) {
            bodyStart = nextNewline + 1;
          }
        }
      } else {
        const lineEnd = normalized.indexOf('\n', markerStart);
        bodyStart = lineEnd !== -1 ? lineEnd + 1 : normalized.length;
      }

      bodyText = normalized.slice(bodyStart);
    } else {
      headerText = normalized.slice(0, 4000);
    }

    const endMatch = bodyText.match(/\*{2,}\s*END\s+OF/i);
    if (endMatch && typeof endMatch.index === 'number') {
      bodyText = bodyText.slice(0, endMatch.index);
    } else if (isTruncated) {
      // Drop any partial trailing fragment if the API truncated a huge book mid-sentence
      const lastBreak = bodyText.lastIndexOf('\n\n');
      if (lastBreak > bodyText.length * 0.5) {
        bodyText = bodyText.slice(0, lastBreak);
      }
    }

    const headerLines = headerText.split('\n');
    const extractedTitle = extractHeaderField(headerLines, 'Title');
    const extractedAuthor = extractHeaderField(headerLines, 'Author');

    const title = extractedTitle || rawId;
    const author = extractedAuthor || 'Unknown Author';

    // Extract numeric Gutenberg ID for linking when present
    const idDigitsMatch = rawId.match(/\d+/);
    const numericId = idDigitsMatch ? idDigitsMatch[0] : null;

    // Clean paragraphs: Gutenberg files hard-wrap at ~72 chars with single \n,
    // while blank lines separate paragraphs.
    const paragraphs = bodyText
      .split(/\n\s*\n+/)
      .map((para) => para.replace(/\s+/g, ' ').trim())
      .filter((para) => para.length > 0);

    const words = [];
    for (const para of paragraphs) {
      const pWords = para.split(' ').filter(Boolean);
      for (const w of pWords) words.push(w);
    }

    return {
      id: rawId,
      numericId,
      title,
      author,
      paragraphs,
      totalWords: words.length,
    };
  }

  function paginateBook(paragraphs, targetWords = TARGET_WORDS_PER_PAGE) {
    const pages = [];
    let currentParagraphs = [];
    let currentParaWords = [];
    let currentPageWordCount = 0;

    const minBreak = Math.round(targetWords * 0.88); // ~220 words
    const maxBreak = Math.round(targetWords * 1.12); // ~280 words
    const sentenceEndRe = /[.!?]["'”’)\]]*$/;

    function flushParagraph() {
      if (currentParaWords.length > 0) {
        currentParagraphs.push(currentParaWords.join(' '));
        currentParaWords = [];
      }
    }

    function flushPage() {
      flushParagraph();
      if (currentParagraphs.length > 0) {
        const words = currentParagraphs.flatMap((p) => p.split(' ').filter(Boolean));
        pages.push({ paragraphs: currentParagraphs, words });
        currentParagraphs = [];
        currentPageWordCount = 0;
      }
    }

    for (let p = 0; p < paragraphs.length; p++) {
      const pWords = paragraphs[p].split(' ').filter(Boolean);

      for (let w = 0; w < pWords.length; w++) {
        const word = pWords[w];
        currentParaWords.push(word);
        currentPageWordCount++;

        const isLastWordInPara = w === pWords.length - 1;
        const isSentenceEnd = sentenceEndRe.test(word);

        const shouldBreak =
          (currentPageWordCount >= minBreak && (isSentenceEnd || isLastWordInPara)) ||
          currentPageWordCount >= maxBreak;

        if (shouldBreak) {
          flushPage();
        }
      }

      flushParagraph();
    }

    flushPage();

    // Merge a tiny trailing stub page into the previous page
    if (pages.length > 1 && pages[pages.length - 1].words.length < 80) {
      const stub = pages.pop();
      const prev = pages[pages.length - 1];
      prev.paragraphs.push(...stub.paragraphs);
      prev.words.push(...stub.words);
    }

    return pages;
  }

  /* ------------------------------------------------------------------
   * Cut-Up Engine
   * ------------------------------------------------------------------ */

  function sliceAndShuffleWords(words, minSize, maxSize) {
    const chunks = [];
    let i = 0;

    while (i < words.length) {
      const remaining = words.length - i;
      let len = randomInt(minSize, maxSize);

      // Avoid leaving a tiny fragment below minSize when we can fold it into the final chunk
      if (remaining <= maxSize) {
        len = remaining;
      } else if (remaining - len < minSize) {
        len = Math.max(minSize, remaining - minSize);
      }

      const slice = words.slice(i, i + len);
      chunks.push({
        text: slice.join(' '),
        wordCount: slice.length,
      });
      i += len;
    }

    // Fisher-Yates shuffle
    for (let j = chunks.length - 1; j > 0; j--) {
      const k = Math.floor(Math.random() * (j + 1));
      [chunks[j], chunks[k]] = [chunks[k], chunks[j]];
    }

    return chunks;
  }

  function groupChunksIntoParagraphs(chunks) {
    // Group shuffled chunks into ~80–95 word paragraphs so the sheet reads like a printed page
    const paragraphs = [];
    let current = [];
    let count = 0;
    let target = randomInt(72, 96);

    for (const chunk of chunks) {
      current.push(chunk);
      count += chunk.wordCount;
      if (count >= target) {
        paragraphs.push(current);
        current = [];
        count = 0;
        target = randomInt(72, 96);
      }
    }

    if (current.length > 0) {
      if (paragraphs.length > 0 && count < 32) {
        paragraphs[paragraphs.length - 1].push(...current);
      } else {
        paragraphs.push(current);
      }
    }

    return paragraphs;
  }

  function recutCurrentPage() {
    if (!state.book) return;
    const page = state.book.pages[state.pageIndex];
    state.currentChunks = sliceAndShuffleWords(page.words, state.minChunk, state.maxChunk);
    state.cutParagraphs = groupChunksIntoParagraphs(state.currentChunks);
    renderSheet();
  }

  function pickAnotherPage() {
    if (!state.book) return;
    const totalPages = state.book.pages.length;
    if (totalPages <= 1) {
      recutCurrentPage();
      return;
    }

    let nextIndex = state.pageIndex;
    while (nextIndex === state.pageIndex) {
      nextIndex = randomInt(0, totalPages - 1);
    }

    state.pageIndex = nextIndex;
    recutCurrentPage();
  }

  /* ------------------------------------------------------------------
   * Loading a Random Book (with Auto-Reroll)
   * ------------------------------------------------------------------ */

  async function loadRandomBook() {
    if (state.activeController) {
      state.activeController.abort();
    }
    const controller = new AbortController();
    state.activeController = controller;
    const { signal } = controller;

    setLoading(true, 'Pulling a random volume from Project Gutenberg…');

    try {
      if (!state.sizeLoaded) {
        setStatus('Querying Project Gutenberg catalog size…');
        await fetchDatasetSize(signal);
      }

      const triedOffsets = new Set();

      for (let roll = 1; roll <= MAX_AUTO_REROLLS; roll++) {
        if (signal.aborted) return;

        let offset = randomInt(0, state.totalRows - 1);
        let guard = 0;
        while (triedOffsets.has(offset) && guard < 20) {
          offset = randomInt(0, state.totalRows - 1);
          guard++;
        }
        triedOffsets.add(offset);

        if (roll === 1) {
          setStatus(`Fetching volume #${formatNumber(offset + 1)} from archive…`);
        }

        const raw = await fetchBookAtOffset(offset, signal);
        const parsed = parseGutenbergBook(raw.id, raw.text, raw.truncated);

        if (REFERENCE_NOISE_RE.test(parsed.title)) {
          const shortTitle =
            parsed.title.length > 48 ? `${parsed.title.slice(0, 45)}…` : parsed.title;
          setStatus(
            `Skipping reference work (“${shortTitle}”) — rolling again (${roll}/${MAX_AUTO_REROLLS})…`
          );
          continue;
        }

        if (parsed.totalWords < MIN_BOOK_WORDS) {
          setStatus(
            `Skipping short text (${parsed.totalWords} words) — rolling again (${roll}/${MAX_AUTO_REROLLS})…`
          );
          continue;
        }

        const pages = paginateBook(parsed.paragraphs, TARGET_WORDS_PER_PAGE);
        if (pages.length === 0) {
          setStatus(`Could not paginate text — rolling again (${roll}/${MAX_AUTO_REROLLS})…`);
          continue;
        }

        state.book = {
          id: parsed.id,
          numericId: parsed.numericId,
          title: parsed.title,
          author: parsed.author,
          totalWords: parsed.totalWords,
          pages,
        };
        state.pageIndex = randomInt(0, pages.length - 1);
        state.currentChunks = sliceAndShuffleWords(
          pages[state.pageIndex].words,
          state.minChunk,
          state.maxChunk
        );
        state.cutParagraphs = groupChunksIntoParagraphs(state.currentChunks);

        setLoading(false);
        renderSheet();
        return;
      }

      throw new Error(
        `Skipped ${MAX_AUTO_REROLLS} consecutive books (reference works or under ${MIN_BOOK_WORDS} words). Try rolling again.`
      );
    } catch (err) {
      if (err.name === 'AbortError') return;
      setError(err.message || 'Unable to load a book from the Hugging Face archive.');
    } finally {
      if (state.activeController === controller) {
        state.activeController = null;
      }
    }
  }

  /* ------------------------------------------------------------------
   * UI State & Rendering
   * ------------------------------------------------------------------ */

  function setStatus(message) {
    el.statusPanel.classList.remove('hidden', 'is-error');
    el.btnRetry.classList.add('hidden');
    el.statusMessage.textContent = message;
  }

  function setLoading(isLoading, message) {
    state.loading = isLoading;
    el.sheet.classList.toggle('is-loading', isLoading);

    if (isLoading) {
      el.pageText.classList.add('hidden');
      el.btnCopy.classList.add('hidden');
      el.sheetStats.textContent = '\u00a0';
      if (message) setStatus(message);
    } else {
      el.statusPanel.classList.add('hidden');
      el.pageText.classList.remove('hidden');
      el.btnCopy.classList.remove('hidden');
    }

    syncControls();
  }

  function setError(message) {
    state.loading = false;
    el.sheet.classList.remove('is-loading');
    el.pageText.classList.add('hidden');
    el.btnCopy.classList.add('hidden');
    el.statusPanel.classList.remove('hidden');
    el.statusPanel.classList.add('is-error');
    el.statusMessage.textContent = message;
    el.btnRetry.classList.remove('hidden');
    el.sheetStats.textContent = '\u00a0';
    syncControls();
  }

  function syncControls() {
    const hasBook = Boolean(state.book) && !state.loading;
    const multiplePages = hasBook && state.book.pages.length > 1;

    el.btnRecut.disabled = !hasBook;
    el.btnAnotherPage.disabled = !multiplePages;
    el.btnViewCutup.disabled = !hasBook;
    el.btnViewOriginal.disabled = !hasBook;

    el.btnViewCutup.classList.toggle('is-active', state.viewMode === 'cutup');
    el.btnViewCutup.setAttribute('aria-pressed', String(state.viewMode === 'cutup'));
    el.btnViewOriginal.classList.toggle('is-active', state.viewMode === 'original');
    el.btnViewOriginal.setAttribute('aria-pressed', String(state.viewMode === 'original'));

    el.minVal.textContent = String(state.minChunk);
    el.maxVal.textContent = String(state.maxChunk);
    el.minDec.disabled = state.minChunk <= MIN_CHUNK_BOUND;
    el.minInc.disabled = state.minChunk >= MAX_CHUNK_BOUND;
    el.maxDec.disabled = state.maxChunk <= MIN_CHUNK_BOUND;
    el.maxInc.disabled = state.maxChunk >= MAX_CHUNK_BOUND;
    el.chunkSummary.textContent =
      state.minChunk === 1 && state.maxChunk === 1 ? 'word' : 'words';

    if (state.viewMode === 'original') {
      el.modeStamp.textContent = 'ORIGINAL PAGE';
      el.modeStamp.classList.add('is-original');
    } else {
      el.modeStamp.textContent = `CUT-UP · ${chunkLabel().toUpperCase()}`;
      el.modeStamp.classList.remove('is-original');
    }
  }

  function renderSheet() {
    if (!state.book) return;
    const { id, numericId, title, author, pages } = state.book;
    const page = pages[state.pageIndex];

    // Gutenberg ID (linked to Project Gutenberg ebook page when numeric)
    el.metaId.textContent = '';
    const idLabel = document.createTextNode('Gutenberg ');
    el.metaId.appendChild(idLabel);
    const formattedId = /^\d/.test(id) ? `#${id}` : id;
    if (numericId) {
      const link = document.createElement('a');
      link.href = `https://www.gutenberg.org/ebooks/${encodeURIComponent(numericId)}`;
      link.target = '_blank';
      link.rel = 'noopener noreferrer';
      link.textContent = formattedId;
      link.title = `Open Project Gutenberg #${numericId}`;
      el.metaId.appendChild(link);
    } else {
      const span = document.createElement('span');
      span.textContent = formattedId;
      el.metaId.appendChild(span);
    }

    el.metaPage.textContent = `Page ${formatNumber(state.pageIndex + 1)} of ${formatNumber(pages.length)}`;
    el.metaTitle.textContent = title;
    el.metaAuthor.textContent = author;

    // Render body
    el.pageText.textContent = '';
    el.pageText.classList.toggle('is-original', state.viewMode === 'original');

    const frag = document.createDocumentFragment();

    if (state.viewMode === 'original') {
      for (const para of page.paragraphs) {
        const p = document.createElement('p');
        p.textContent = para;
        frag.appendChild(p);
      }
      el.sheetStats.textContent = `${page.words.length} words on this page`;
    } else {
      for (const paraChunks of state.cutParagraphs) {
        const p = document.createElement('p');
        paraChunks.forEach((chunk, idx) => {
          if (idx > 0) p.appendChild(document.createTextNode(' '));
          const span = document.createElement('span');
          span.className = 'cut-chunk';
          span.textContent = chunk.text;
          p.appendChild(span);
        });
        frag.appendChild(p);
      }
      el.sheetStats.textContent =
        `${page.words.length} words · ${state.currentChunks.length} shuffled chunks (${chunkLabel()})`;
    }

    el.pageText.appendChild(frag);
    syncControls();
  }

  function updateChunkRange(newMin, newMax) {
    const clampedMin = Math.max(MIN_CHUNK_BOUND, Math.min(MAX_CHUNK_BOUND, newMin));
    const clampedMax = Math.max(MIN_CHUNK_BOUND, Math.min(MAX_CHUNK_BOUND, newMax));
    state.minChunk = clampedMin;
    state.maxChunk = clampedMax;

    if (state.book && !state.loading) {
      if (state.viewMode !== 'cutup') {
        state.viewMode = 'cutup';
      }
      recutCurrentPage();
    } else {
      syncControls();
    }
  }

  function setViewMode(mode) {
    if (state.viewMode === mode) return;
    state.viewMode = mode;
    renderSheet();
  }

  function getPlainTextForCopy() {
    if (!state.book) return '';
    const page = state.book.pages[state.pageIndex];
    const body =
      state.viewMode === 'original'
        ? page.paragraphs.join('\n\n')
        : state.cutParagraphs.map((grp) => grp.map((c) => c.text).join(' ')).join('\n\n');

    const modeNote =
      state.viewMode === 'original' ? 'Original Page' : `Cut-Up (${chunkLabel()})`;

    return (
      `${state.book.title} — ${state.book.author}\n` +
      `Gutenberg #${state.book.id} · Page ${state.pageIndex + 1} of ${state.book.pages.length} · ${modeNote}\n\n` +
      body
    );
  }

  async function copyCurrentText() {
    const text = getPlainTextForCopy();
    if (!text) return;

    try {
      await navigator.clipboard.writeText(text);
      el.btnCopy.textContent = 'Copied!';
    } catch {
      // Fallback for non-secure contexts
      const area = document.createElement('textarea');
      area.value = text;
      area.style.position = 'fixed';
      area.style.opacity = '0';
      document.body.appendChild(area);
      area.select();
      document.execCommand('copy');
      document.body.removeChild(area);
      el.btnCopy.textContent = 'Copied!';
    }

    clearTimeout(state.copyTimer);
    state.copyTimer = setTimeout(() => {
      el.btnCopy.textContent = 'Copy text';
    }, 1600);
  }

  /* ------------------------------------------------------------------
   * Event Wiring
   * ------------------------------------------------------------------ */

  el.btnRecut.addEventListener('click', () => {
    if (state.viewMode !== 'cutup') {
      state.viewMode = 'cutup';
    }
    recutCurrentPage();
  });

  el.btnAnotherPage.addEventListener('click', () => {
    pickAnotherPage();
  });

  el.btnNewBook.addEventListener('click', () => {
    loadRandomBook();
  });

  el.btnRetry.addEventListener('click', () => {
    loadRandomBook();
  });

  el.minDec.addEventListener('click', () => {
    updateChunkRange(state.minChunk - 1, state.maxChunk);
  });

  el.minInc.addEventListener('click', () => {
    const nextMin = Math.min(MAX_CHUNK_BOUND, state.minChunk + 1);
    updateChunkRange(nextMin, Math.max(state.maxChunk, nextMin));
  });

  el.maxDec.addEventListener('click', () => {
    const nextMax = Math.max(MIN_CHUNK_BOUND, state.maxChunk - 1);
    updateChunkRange(Math.min(state.minChunk, nextMax), nextMax);
  });

  el.maxInc.addEventListener('click', () => {
    updateChunkRange(state.minChunk, state.maxChunk + 1);
  });

  el.btnViewCutup.addEventListener('click', () => setViewMode('cutup'));
  el.btnViewOriginal.addEventListener('click', () => setViewMode('original'));
  el.btnCopy.addEventListener('click', copyCurrentText);

  // Subtle keyboard shortcuts (ignored when focused on interactive inputs or with modifiers)
  document.addEventListener('keydown', (e) => {
    if (e.metaKey || e.ctrlKey || e.altKey) return;
    const tag = e.target?.tagName;
    if (tag === 'INPUT' || tag === 'TEXTAREA' || tag === 'SELECT') return;

    const key = e.key.toLowerCase();
    if (key === 'r' && !el.btnRecut.disabled) {
      e.preventDefault();
      state.viewMode = 'cutup';
      recutCurrentPage();
    } else if (key === 'p' && !el.btnAnotherPage.disabled) {
      e.preventDefault();
      pickAnotherPage();
    } else if (key === 'b') {
      e.preventDefault();
      loadRandomBook();
    } else if (key === 'o' && !el.btnViewOriginal.disabled) {
      e.preventDefault();
      setViewMode(state.viewMode === 'cutup' ? 'original' : 'cutup');
    }
  });

  // Boot
  syncControls();
  loadRandomBook();
})();
