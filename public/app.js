// VideoFetcher Client Application

(function () {
  'use strict';

  // Global State
  let currentExtractionData = null;
  let activeFilter = 'all';
  let activeInspectorSubtab = 'videos';
  let inFlight = null; // AbortController for the active extraction request
  let lastRequestedUrl = '';
  let toastTimer = null;
  let modalReturnFocus = null;
  const HISTORY_STORAGE_KEY = 'videofetcher_history';
  const THEME_STORAGE_KEY = 'videofetcher_theme';
  const CLIENT_TIMEOUT_MS = 60000;

  const $ = (id) => document.getElementById(id);

  // DOM Elements
  const fetchForm = $('fetchForm');
  const urlInput = $('urlInput');
  const inputWrapper = urlInput.closest('.input-wrapper');
  const pasteBtn = $('pasteBtn');
  const clearBtn = $('clearBtn');
  const submitBtn = $('submitBtn');
  const urlError = $('urlError');
  const themeToggleBtn = $('themeToggleBtn');
  const apiStatus = $('apiStatus');

  const loadingState = $('loadingState');
  const loadingStatusText = $('loadingStatusText');
  const errorState = $('errorState');
  const errorTitle = $('errorTitle');
  const errorMessage = $('errorMessage');
  const retryBtn = $('retryBtn');
  const resultsSection = $('resultsSection');

  const pageTitle = $('pageTitle');
  const pageFavicon = $('pageFavicon');
  const pageFinalUrl = $('pageFinalUrl');
  const pageLink = $('pageLink');
  const pageDescription = $('pageDescription');
  const cacheNote = $('cacheNote');
  const refreshBtn = $('refreshBtn');

  const statTotal = $('statTotal');
  const statDirect = $('statDirect');
  const statHls = $('statHls');
  const statEmbeds = $('statEmbeds');
  const statDuration = $('statDuration');

  const countAll = $('countAll');
  const countDirect = $('countDirect');
  const countHls = $('countHls');
  const countEmbeds = $('countEmbeds');

  const videoCardsGrid = $('videoCardsGrid');
  const rawInspectorPanel = $('rawInspectorPanel');
  const inspectorCode = $('inspectorCode');

  const probeModal = $('probeModal');
  const modalBackdrop = $('modalBackdrop');
  const closeModalBtn = $('closeModalBtn');
  const closeModalFooterBtn = $('closeModalFooterBtn');
  const probeLoading = $('probeLoading');
  const probeResults = $('probeResults');
  const probeStatus = $('probeStatus');
  const probeContentType = $('probeContentType');
  const probeSize = $('probeSize');
  const probeRanges = $('probeRanges');
  const probeHeadersCode = $('probeHeadersCode');
  const modalDownloadBtn = $('modalDownloadBtn');
  const downloadAllBtn = $('downloadAllBtn');

  const historySection = $('historySection');
  const historyList = $('historyList');
  const clearHistoryBtn = $('clearHistoryBtn');

  const toast = $('toast');
  const toastMessage = $('toastMessage');

  // 1. Initialize Application
  function init() {
    initTheme();
    initHistory();
    checkHealth();
    bindEvents();
    updateClearButton();

    // Support shareable links: /?url=https://example.com
    try {
      const shared = new URLSearchParams(window.location.search).get('url');
      if (shared) {
        urlInput.value = shared;
        updateClearButton();
        fetchVideos(shared);
      }
    } catch {
      // ignore
    }
  }

  // 2. Event Listeners
  function bindEvents() {
    fetchForm.addEventListener('submit', handleFormSubmit);

    urlInput.addEventListener('input', () => {
      updateClearButton();
      clearInputError();
    });

    clearBtn.addEventListener('click', () => {
      urlInput.value = '';
      updateClearButton();
      clearInputError();
      urlInput.focus();
    });

    pasteBtn.addEventListener('click', handlePaste);

    themeToggleBtn.addEventListener('click', toggleTheme);
    clearHistoryBtn.addEventListener('click', clearHistory);
    downloadAllBtn?.addEventListener('click', handleExportAllUrls);
    refreshBtn?.addEventListener('click', () => {
      if (lastRequestedUrl) fetchVideos(lastRequestedUrl, { refresh: true });
    });
    retryBtn?.addEventListener('click', () => {
      if (lastRequestedUrl) fetchVideos(lastRequestedUrl, { refresh: true });
    });

    document.querySelectorAll('.tab-btn').forEach((btn) => {
      btn.addEventListener('click', () => setFilter(btn.getAttribute('data-filter') || 'all'));
    });

    document.querySelectorAll('.subtab-btn').forEach((btn) => {
      btn.addEventListener('click', () => {
        document.querySelectorAll('.subtab-btn').forEach((b) => b.classList.remove('active'));
        btn.classList.add('active');
        activeInspectorSubtab = btn.getAttribute('data-subtab') || 'videos';
        renderInspectorContent();
      });
    });

    closeModalBtn.addEventListener('click', closeModal);
    closeModalFooterBtn.addEventListener('click', closeModal);
    modalBackdrop.addEventListener('click', closeModal);
    document.addEventListener('keydown', (e) => {
      if (e.key === 'Escape' && !probeModal.hidden) {
        closeModal();
      }
      if (e.key === 'Tab' && !probeModal.hidden) {
        trapFocus(e);
      }
    });

    // Follow OS theme changes while the user hasn't chosen explicitly
    if (window.matchMedia) {
      window.matchMedia('(prefers-color-scheme: light)').addEventListener?.('change', () => updateThemeButtonLabel());
    }
  }

  function setFilter(filter) {
    activeFilter = filter;
    document.querySelectorAll('.tab-btn').forEach((b) => {
      const active = b.getAttribute('data-filter') === filter;
      b.classList.toggle('active', active);
      b.setAttribute('aria-selected', active ? 'true' : 'false');
    });
    renderVideos();
  }

  function updateClearButton() {
    clearBtn.hidden = !urlInput.value;
  }

  // 3. Theme Handling
  function getStoredTheme() {
    try {
      const t = localStorage.getItem(THEME_STORAGE_KEY);
      return t === 'light' || t === 'dark' ? t : null;
    } catch {
      return null;
    }
  }

  function systemPrefersLight() {
    return Boolean(window.matchMedia && window.matchMedia('(prefers-color-scheme: light)').matches);
  }

  function currentTheme() {
    return getStoredTheme() || (systemPrefersLight() ? 'light' : 'dark');
  }

  function initTheme() {
    const stored = getStoredTheme();
    if (stored) {
      document.documentElement.setAttribute('data-theme', stored);
    } else {
      document.documentElement.removeAttribute('data-theme');
    }
    updateThemeButtonLabel();
  }

  function toggleTheme() {
    const next = currentTheme() === 'dark' ? 'light' : 'dark';
    document.documentElement.setAttribute('data-theme', next);
    try {
      localStorage.setItem(THEME_STORAGE_KEY, next);
    } catch {
      // storage unavailable
    }
    updateThemeButtonLabel();
  }

  function updateThemeButtonLabel() {
    const next = currentTheme() === 'dark' ? 'light' : 'dark';
    themeToggleBtn.setAttribute('aria-label', 'Switch to ' + next + ' theme');
    themeToggleBtn.title = 'Switch to ' + next + ' theme';
  }

  // 4. API Health Check
  async function checkHealth() {
    const label = apiStatus.querySelector('.status-label');
    try {
      const res = await fetchWithTimeout('/api/health', {}, 8000);
      if (res.ok) {
        apiStatus.classList.add('is-online');
        apiStatus.classList.remove('is-offline');
        label.textContent = 'Online';
        return;
      }
      throw new Error('unhealthy');
    } catch {
      apiStatus.classList.add('is-offline');
      apiStatus.classList.remove('is-online');
      label.textContent = 'Offline';
    }
  }

  // 5. Clipboard helpers
  async function handlePaste() {
    let text = '';
    try {
      if (navigator.clipboard && navigator.clipboard.readText && window.isSecureContext) {
        text = await navigator.clipboard.readText();
      } else {
        throw new Error('clipboard unavailable');
      }
    } catch {
      // Fallback: focus the field so the user can paste with keyboard / long-press
      urlInput.focus();
      urlInput.select();
      const isMac = /Mac|iPhone|iPad/.test(navigator.platform || '');
      showToast('Clipboard access is blocked. Press ' + (isMac ? '⌘V' : 'Ctrl+V') + ' to paste.', 'error');
      return;
    }

    text = (text || '').trim();
    if (!text) {
      showToast('Clipboard is empty.', 'error');
      return;
    }
    urlInput.value = text;
    updateClearButton();
    clearInputError();
    urlInput.focus();
    showToast('Pasted from clipboard');
  }

  async function copyToClipboard(text, successMsg) {
    const message = successMsg || 'Copied to clipboard!';
    try {
      if (navigator.clipboard && navigator.clipboard.writeText && window.isSecureContext) {
        await navigator.clipboard.writeText(text);
        showToast(message, 'success');
        return true;
      }
    } catch {
      // fall through to legacy fallback
    }

    // Legacy fallback for insecure contexts or denied permissions
    try {
      const ta = document.createElement('textarea');
      ta.value = text;
      ta.setAttribute('readonly', '');
      ta.style.position = 'fixed';
      ta.style.top = '0';
      ta.style.left = '0';
      ta.style.opacity = '0';
      document.body.appendChild(ta);
      ta.focus();
      ta.select();
      ta.setSelectionRange(0, text.length);
      const ok = document.execCommand('copy');
      document.body.removeChild(ta);
      if (ok) {
        showToast(message, 'success');
        return true;
      }
    } catch {
      // ignore
    }
    showToast('Could not copy automatically. Select the text and copy it manually.', 'error');
    return false;
  }

  // 6. Networking helpers
  async function fetchWithTimeout(resource, options, timeoutMs, externalSignal) {
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(new DOMException('timeout', 'TimeoutError')), timeoutMs);
    const onExternalAbort = () => controller.abort(externalSignal.reason);
    if (externalSignal) {
      if (externalSignal.aborted) controller.abort(externalSignal.reason);
      else externalSignal.addEventListener('abort', onExternalAbort, { once: true });
    }
    try {
      return await fetch(resource, { ...(options || {}), signal: controller.signal });
    } finally {
      clearTimeout(timer);
      externalSignal?.removeEventListener?.('abort', onExternalAbort);
    }
  }

  async function readJsonSafe(response) {
    const text = await response.text();
    if (!text) return null;
    try {
      return JSON.parse(text);
    } catch {
      return { success: false, error: 'The server returned an unexpected response (HTTP ' + response.status + ').' };
    }
  }

  // Client-side validation mirroring the server rules, for instant feedback
  function validateUrlInput(value) {
    const v = value.trim().replace(/^["'<]+|[>"']+$/g, '');
    if (!v) return 'Enter a page URL to fetch.';
    if (/\s/.test(v)) return 'URLs cannot contain spaces.';
    if (/^(javascript|data|file|blob|mailto|ftp):/i.test(v)) return 'Only http:// and https:// URLs are supported.';
    let candidate = v;
    if (candidate.startsWith('//')) candidate = 'https:' + candidate;
    else if (!/^[a-z][a-z0-9+.-]*:/i.test(candidate)) candidate = 'https://' + candidate;
    try {
      const u = new URL(candidate);
      if (u.protocol !== 'http:' && u.protocol !== 'https:') return 'Only http:// and https:// URLs are supported.';
      if (!u.hostname.includes('.') && u.hostname !== 'localhost') return 'That does not look like a valid website address.';
    } catch {
      return 'That does not look like a valid URL.';
    }
    return null;
  }

  function showInputError(msg) {
    urlError.textContent = msg;
    urlError.hidden = false;
    inputWrapper.classList.add('has-error');
    urlInput.setAttribute('aria-invalid', 'true');
  }

  function clearInputError() {
    urlError.hidden = true;
    inputWrapper.classList.remove('has-error');
    urlInput.removeAttribute('aria-invalid');
  }

  async function handleFormSubmit(e) {
    e.preventDefault();
    if (inFlight) return; // prevent double submits
    const url = urlInput.value.trim();
    const problem = validateUrlInput(url);
    if (problem) {
      showInputError(problem);
      urlInput.focus();
      return;
    }
    await fetchVideos(url);
  }

  function friendlyError(data, status) {
    const code = data && data.code;
    switch (code) {
      case 'UPSTREAM_TIMEOUT':
        return ['The website timed out', 'The website took too long to respond. It may be slow or blocking automated requests. Try again in a moment.'];
      case 'ACCESS_DENIED':
        return ['Access refused', data.error];
      case 'PAGE_NOT_FOUND':
        return ['Page not found', 'The website returned "not found" for this URL. Check the address and try again.'];
      case 'PRIVATE_ADDRESS_BLOCKED':
        return ['Address not allowed', data.error];
      case 'UNSUPPORTED_CONTENT_TYPE':
        return ['Unsupported content', data.error];
      case 'RESPONSE_TOO_LARGE':
        return ['Page too large', data.error];
      case 'NETWORK_ERROR':
        return ['Could not reach the website', data.error];
      default:
        if (status === 429) return ['Too many requests', 'Please wait a moment before trying again.'];
        return ['Fetch failed', (data && data.error) || 'Failed to fetch video streams (HTTP ' + status + ').'];
    }
  }

  async function fetchVideos(targetUrl, opts) {
    const refresh = Boolean(opts && opts.refresh);

    // Cancel any previous request
    if (inFlight) inFlight.abort();
    const controller = new AbortController();
    inFlight = controller;
    lastRequestedUrl = targetUrl;

    showLoading(true);
    hideError();
    resultsSection.hidden = true;
    loadingStatusText.textContent = 'Fetching the page and scanning for video streams…';
    const slowTimer = setTimeout(() => {
      loadingStatusText.textContent = 'Still working… the website is taking longer than usual to respond.';
    }, 8000);

    try {
      const response = await fetchWithTimeout(
        '/api/fetch' + (refresh ? '?refresh=1' : ''),
        {
          method: 'POST',
          headers: { 'Content-Type': 'application/json', Accept: 'application/json' },
          body: JSON.stringify({ url: targetUrl })
        },
        CLIENT_TIMEOUT_MS,
        controller.signal
      );

      const data = await readJsonSafe(response);

      if (!response.ok || !data || !data.success) {
        if (response.status === 400 && data && data.error) {
          showInputError(data.error);
        }
        const [title, msg] = friendlyError(data, response.status);
        showError(msg, title, response.status !== 400);
        return;
      }

      currentExtractionData = data;
      saveToHistory(targetUrl, data.metadata && data.metadata.title);
      renderResults(data);
    } catch (err) {
      if (controller.signal.aborted && inFlight !== controller) {
        return; // superseded by a newer request
      }
      if (err && (err.name === 'AbortError' || err.name === 'TimeoutError')) {
        showError('The request took too long and was cancelled. Please try again.', 'Request timed out', true);
      } else if (typeof navigator !== 'undefined' && navigator.onLine === false) {
        showError('You appear to be offline. Check your connection and try again.', 'No connection', true);
      } else {
        showError('Could not contact the VideoFetcher service. Please try again.', 'Network error', true);
      }
    } finally {
      clearTimeout(slowTimer);
      if (inFlight === controller) {
        inFlight = null;
        showLoading(false);
      }
    }
  }

  // 7. Render Results
  function renderResults(data) {
    resultsSection.hidden = false;
    const meta = data.metadata || {};
    const stats = data.stats || {};
    const videos = Array.isArray(data.videos) ? data.videos : [];

    pageTitle.textContent = meta.title || 'Untitled Page';
    pageFinalUrl.textContent = meta.finalUrl || meta.requestedUrl || '';
    pageLink.href = meta.finalUrl || meta.requestedUrl || '#';
    pageDescription.textContent = meta.description || 'No meta description found.';

    if (meta.favicon && /^https?:/i.test(meta.favicon)) {
      pageFavicon.src = meta.favicon;
      pageFavicon.hidden = false;
      pageFavicon.onerror = () => {
        pageFavicon.hidden = true;
      };
    } else {
      pageFavicon.hidden = true;
    }

    if (data.cached) {
      cacheNote.textContent = 'Served from a recent lookup (cached for up to 60 seconds). Use Refresh to fetch again.';
      cacheNote.hidden = false;
    } else {
      cacheNote.hidden = true;
    }

    statTotal.textContent = stats.totalFound ?? videos.length;
    statDirect.textContent = stats.directPlayable ?? 0;
    statHls.textContent = stats.hlsStreams ?? 0;
    statEmbeds.textContent = stats.embeds ?? 0;
    statDuration.textContent = (stats.scanDurationMs ?? 0) + 'ms';

    countAll.textContent = videos.length;
    countDirect.textContent = videos.filter((v) => v.isDirectStream).length;
    countHls.textContent = videos.filter((v) => v.format === 'm3u8').length;
    countEmbeds.textContent = videos.filter((v) => v.format === 'embed').length;

    const inspector = data.rawInspector || {};
    $('subtabVideoCount').textContent = (inspector.videoElements || []).length;
    $('subtabMetaCount').textContent = (inspector.metaTags || []).length;
    $('subtabJsonCount').textContent = (inspector.jsonLdObjects || []).length;
    $('subtabScriptCount').textContent = (inspector.scriptMatches || []).length;
    $('subtabIframeCount').textContent = (inspector.iframes || []).length;

    setFilter('all');
    renderInspectorContent();
  }

  // 8. Render Video Grid
  function renderVideos() {
    if (!currentExtractionData) return;

    if (activeFilter === 'inspector') {
      videoCardsGrid.hidden = true;
      rawInspectorPanel.hidden = false;
      return;
    }

    videoCardsGrid.hidden = false;
    videoCardsGrid.style.display = 'grid';
    rawInspectorPanel.hidden = true;
    videoCardsGrid.innerHTML = '';

    const allVideos = Array.isArray(currentExtractionData.videos) ? currentExtractionData.videos : [];
    let filtered = allVideos;

    if (activeFilter === 'direct') {
      filtered = allVideos.filter((v) => v.isDirectStream);
    } else if (activeFilter === 'hls') {
      filtered = allVideos.filter((v) => v.format === 'm3u8');
    } else if (activeFilter === 'embeds') {
      filtered = allVideos.filter((v) => v.format === 'embed');
    }

    if (filtered.length === 0) {
      const noneAtAll = allVideos.length === 0;
      videoCardsGrid.innerHTML = `
        <div class="card empty-state">
          <svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.5" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true">
            <rect x="2" y="4" width="20" height="16" rx="2"></rect>
            <path d="m10 9 5 3-5 3z"></path>
          </svg>
          <h3>${noneAtAll ? 'No video streams found' : 'Nothing matches this filter'}</h3>
          <p>${
            noneAtAll
              ? 'This page does not expose any video links in its HTML. Some sites load video only after JavaScript runs or through protected players, which cannot be detected here.'
              : 'Try another filter or switch back to All.'
          }</p>
        </div>
      `;
      return;
    }

    filtered.forEach((video, index) => {
      videoCardsGrid.appendChild(createVideoCard(video, index));
    });
  }

  const ICON = {
    download: '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" width="16" height="16" aria-hidden="true"><path d="M21 15v4a2 2 0 0 1-2 2H5a2 2 0 0 1-2-2v-4"></path><polyline points="7 10 12 15 17 10"></polyline><line x1="12" y1="15" x2="12" y2="3"></line></svg>',
    external: '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" width="14" height="14" aria-hidden="true"><path d="M18 13v6a2 2 0 0 1-2 2H5a2 2 0 0 1-2-2V8a2 2 0 0 1 2-2h6"></path><polyline points="15 3 21 3 21 9"></polyline><line x1="10" y1="14" x2="21" y2="3"></line></svg>',
    copy: '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" width="14" height="14" aria-hidden="true"><rect x="9" y="9" width="13" height="13" rx="2" ry="2"></rect><path d="M5 15H4a2 2 0 0 1-2-2V4a2 2 0 0 1 2-2h9a2 2 0 0 1 2 2v1"></path></svg>',
    info: '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" width="14" height="14" aria-hidden="true"><circle cx="12" cy="12" r="10"></circle><line x1="12" y1="16" x2="12" y2="12"></line><line x1="12" y1="8" x2="12.01" y2="8"></line></svg>',
    play: '<svg viewBox="0 0 24 24" fill="currentColor" aria-hidden="true"><polygon points="6 4 19 12 6 20 6 4"></polygon></svg>'
  };

  function shellQuote(value) {
    return '"' + String(value).replace(/(["\\$\`])/g, '\\$1') + '"';
  }

  function buildFfmpegCommand(video) {
    const out = getFilenameForVideo(video).replace(/\.(m3u8|mpd)$/i, '.mp4');
    const referer = currentExtractionData?.metadata?.finalUrl;
    const headers = referer ? ' -headers ' + shellQuote('Referer: ' + referer) : '';
    return 'ffmpeg' + headers + ' -i ' + shellQuote(video.url) + ' -c copy -bsf:a aac_adtstoasc ' + shellQuote(out.endsWith('.mp4') ? out : out + '.mp4');
  }

  function buildYtdlpCommand(video) {
    const referer = currentExtractionData?.metadata?.finalUrl;
    const ref = referer ? ' --referer ' + shellQuote(referer) : '';
    return 'yt-dlp' + ref + ' ' + shellQuote(video.url);
  }

  function formatDuration(value) {
    if (value === undefined || value === null || value === '') return '';
    if (typeof value === 'number' && isFinite(value)) {
      const s = Math.round(value);
      const h = Math.floor(s / 3600);
      const m = Math.floor((s % 3600) / 60);
      const sec = s % 60;
      return (h ? h + ':' + String(m).padStart(2, '0') : m) + ':' + String(sec).padStart(2, '0');
    }
    const str = String(value).trim();
    const iso = str.match(/^P(?:(\d+)D)?T?(?:(\d+)H)?(?:(\d+)M)?(?:(\d+(?:\.\d+)?)S)?$/i);
    if (iso && (iso[1] || iso[2] || iso[3] || iso[4])) {
      const total = (Number(iso[1] || 0) * 86400) + (Number(iso[2] || 0) * 3600) + (Number(iso[3] || 0) * 60) + Math.round(Number(iso[4] || 0));
      return formatDuration(total);
    }
    return str;
  }

  // 9. Create Video Card Element
  function createVideoCard(video, index) {
    const card = document.createElement('article');
    card.className = 'video-card';

    const format = video.format || 'unknown';
    const formatPillClass = 'pill-' + format;
    const formatLabel = format.toUpperCase();
    const resolutionPill = video.resolution ? '<span class="pill pill-res">' + escapeHtml(video.resolution) + '</span>' : '';
    const sourceLabel = formatSourceLabel(video.sourceType);
    const duration = formatDuration(video.duration);
    const suggestedFilename = getFilenameForVideo(video);
    const mediaContainerId = 'player-container-' + index + '-' + Math.random().toString(36).slice(2, 7);
    const referer = currentExtractionData?.metadata?.finalUrl || '';
    const proxyDownload =
      '/api/proxy?url=' + encodeURIComponent(video.url) +
      '&referer=' + encodeURIComponent(referer) +
      '&download=1&filename=' + encodeURIComponent(suggestedFilename);

    const commands = [];
    if (video.isDirectStream && (format === 'm3u8' || format === 'mpd')) {
      commands.push({ label: 'ffmpeg', cmd: buildFfmpegCommand(video), toast: 'ffmpeg command copied! Run it in a terminal to save a full MP4.' });
    }
    commands.push({ label: 'yt-dlp', cmd: buildYtdlpCommand(video), toast: 'yt-dlp command copied! Run it in a terminal to download.' });

    card.innerHTML = `
      <div class="video-media-wrapper" id="${mediaContainerId}">
        ${createMediaPreviewHtml(video)}
        ${duration ? '<span class="media-duration">' + escapeHtml(duration) + '</span>' : ''}
      </div>

      <div class="video-card-body">
        <div class="badge-row">
          <span class="pill ${formatPillClass}">${escapeHtml(formatLabel)}</span>
          <span class="pill pill-source">${escapeHtml(sourceLabel)}</span>
          ${resolutionPill}
          ${duration ? '<span class="pill pill-duration">' + escapeHtml(duration) + '</span>' : ''}
          <span class="pill pill-confidence" title="Extraction confidence">${Number(video.confidence) || 0}%</span>
        </div>

        <h3 class="card-video-title" title="${escapeHtml(video.title || '')}">${escapeHtml(video.title || 'Video Stream')}</h3>

        <div class="context-row" title="${escapeHtml(video.context || '')}">${escapeHtml(video.context || '')}</div>

        <div class="url-container">
          <div class="url-header-row">
            <span>Video Stream URL</span>
            <button type="button" class="url-copy-link" title="Copy full URL to clipboard">Copy</button>
          </div>
          <div class="url-preview-row" tabindex="0" role="textbox" aria-readonly="true" aria-label="Full video URL. Click to select all." title="Full video URL (click to select all)">${escapeHtml(video.url)}</div>
        </div>

        <div class="card-actions">
          ${
            video.isDirectStream
              ? '<a href="' + escapeHtml(proxyDownload) + '" class="btn btn-primary download-btn" download="' + escapeHtml(suggestedFilename) + '" title="Download via the streaming proxy (adds the page Referer and forces a file download)">' +
                ICON.download + (format === 'm3u8' ? 'Download M3U8 Playlist' : format === 'mpd' ? 'Download MPD Manifest' : 'Download Video') + '</a>' +
                '<a href="' + escapeHtml(video.url) + '" target="_blank" rel="noopener noreferrer" class="btn btn-secondary direct-link-btn" title="Open direct media URL in new tab">' +
                ICON.external + 'Direct Link</a>'
              : '<a href="' + escapeHtml(video.embedInfo?.embedUrl || video.url) + '" target="_blank" rel="noopener noreferrer" class="btn btn-primary download-btn" title="Open embed player in new window">' +
                ICON.external + 'Open Player</a>'
          }
          <button type="button" class="btn btn-secondary copy-btn" title="Copy video stream URL to clipboard">${ICON.copy}Copy URL</button>
          <button type="button" class="btn btn-secondary probe-btn" title="Inspect HTTP headers, size, and status">${ICON.info}Inspect</button>
        </div>

        <details class="advanced-actions">
          <summary>Advanced: command-line download</summary>
          <div class="command-list">
            ${commands
              .map(
                (c, i) =>
                  '<div class="command-row"><code>' + escapeHtml(c.cmd) + '</code>' +
                  '<button type="button" class="btn btn-secondary cmd-copy-btn" data-cmd-index="' + i + '" aria-label="Copy ' + c.label + ' command">Copy ' + c.label + '</button></div>'
              )
              .join('')}
          </div>
        </details>
      </div>
    `;

    const selectUrl = (el) => {
      if (window.getSelection && document.createRange) {
        const sel = window.getSelection();
        const range = document.createRange();
        range.selectNodeContents(el);
        sel?.removeAllRanges();
        sel?.addRange(range);
      }
    };

    card.querySelector('.url-copy-link')?.addEventListener('click', () => copyToClipboard(video.url, 'Video URL copied to clipboard!'));
    const urlPreviewRow = card.querySelector('.url-preview-row');
    urlPreviewRow?.addEventListener('click', () => selectUrl(urlPreviewRow));
    urlPreviewRow?.addEventListener('focus', () => selectUrl(urlPreviewRow));
    card.querySelector('.copy-btn')?.addEventListener('click', () => copyToClipboard(video.url, 'Video URL copied to clipboard!'));

    card.querySelectorAll('.cmd-copy-btn').forEach((btn) => {
      btn.addEventListener('click', () => {
        const c = commands[Number(btn.getAttribute('data-cmd-index'))];
        if (c) copyToClipboard(c.cmd, c.toast);
      });
    });

    card.querySelector('.probe-btn')?.addEventListener('click', (e) => openProbeModal(video.url, e.currentTarget));
    card.querySelector('.play-overlay-btn')?.addEventListener('click', () => startVideoPlayback(mediaContainerId, video));

    const thumb = card.querySelector('img.video-thumbnail-placeholder');
    if (thumb) {
      thumb.addEventListener('error', () => {
        const wrapper = thumb.parentElement;
        const dur = wrapper.querySelector('.media-duration');
        wrapper.innerHTML = fallbackMediaHtml();
        if (dur) wrapper.appendChild(dur);
        wrapper.querySelector('.play-overlay-btn')?.addEventListener('click', () => startVideoPlayback(mediaContainerId, video));
      });
    }

    return card;
  }

  function fallbackMediaHtml() {
    return `
      <div class="media-fallback">
        <svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.5" aria-hidden="true">
          <rect x="2" y="3" width="20" height="18" rx="2"></rect>
          <line x1="7" y1="3" x2="7" y2="21"></line>
          <line x1="17" y1="3" x2="17" y2="21"></line>
          <line x1="2" y1="12" x2="22" y2="12"></line>
        </svg>
        <button type="button" class="play-overlay-btn" aria-label="Load video player">Load Video Player</button>
      </div>
    `;
  }

  function createMediaPreviewHtml(video) {
    if (video.format === 'embed' && video.embedInfo?.embedUrl && !video.thumbnail) {
      return `
        <iframe src="${escapeHtml(video.embedInfo.embedUrl)}"
                class="video-iframe"
                title="${escapeHtml(video.title || 'Embedded video')}"
                loading="lazy"
                allow="accelerometer; autoplay; clipboard-write; encrypted-media; gyroscope; picture-in-picture"
                allowfullscreen></iframe>
      `;
    }

    if (video.thumbnail && /^https?:/i.test(video.thumbnail)) {
      return `
        <img src="${escapeHtml(video.thumbnail)}" alt="" loading="lazy" referrerpolicy="no-referrer" class="video-thumbnail-placeholder">
        <button type="button" class="play-overlay-btn" title="Play video" aria-label="Play video">${ICON.play}</button>
      `;
    }

    return fallbackMediaHtml();
  }

  // 10. Interactive Video Player Launcher
  function startVideoPlayback(containerId, video) {
    const container = document.getElementById(containerId);
    if (!container) return;

    if (video.format === 'embed' && video.embedInfo?.embedUrl) {
      container.innerHTML = `
        <iframe src="${escapeHtml(video.embedInfo.embedUrl)}"
                class="video-iframe"
                title="${escapeHtml(video.title || 'Embedded video')}"
                allow="autoplay; encrypted-media; fullscreen"
                allowfullscreen></iframe>
      `;
      return;
    }

    const referer = currentExtractionData?.metadata?.finalUrl || '';
    const streamUrl = '/api/proxy?url=' + encodeURIComponent(video.url) + '&referer=' + encodeURIComponent(referer);

    const videoEl = document.createElement('video');
    videoEl.className = 'video-player';
    videoEl.controls = true;
    videoEl.autoplay = true;
    videoEl.playsInline = true;

    container.innerHTML = '';
    container.appendChild(videoEl);

    const showPlaybackError = () => {
      if (container.querySelector('.playback-error')) return;
      const note = document.createElement('div');
      note.className = 'playback-error media-duration';
      note.style.left = '8px';
      note.style.right = 'auto';
      note.textContent = 'Preview unavailable';
      container.appendChild(note);
    };
    videoEl.addEventListener('error', showPlaybackError);

    if (video.format === 'm3u8') {
      if (typeof window.Hls !== 'undefined' && window.Hls.isSupported()) {
        const hls = new window.Hls();
        hls.loadSource(streamUrl);
        hls.attachMedia(videoEl);
        hls.on(window.Hls.Events.MANIFEST_PARSED, () => {
          videoEl.play().catch(() => {});
        });
        hls.on(window.Hls.Events.ERROR, (_e, data) => {
          if (data && data.fatal) showPlaybackError();
        });
      } else if (videoEl.canPlayType('application/vnd.apple.mpegurl')) {
        videoEl.src = streamUrl;
        videoEl.play().catch(() => {});
      } else {
        videoEl.src = streamUrl;
      }
    } else if (video.format === 'mpd') {
      showPlaybackError();
      videoEl.removeAttribute('autoplay');
    } else {
      videoEl.src = streamUrl;
      videoEl.play().catch(() => {});
    }
  }

  // 11. Raw Inspector Renderer
  function renderInspectorContent() {
    if (!currentExtractionData || !currentExtractionData.rawInspector) return;
    const inspector = currentExtractionData.rawInspector;

    let displayData = null;
    if (activeInspectorSubtab === 'videos') displayData = inspector.videoElements || [];
    else if (activeInspectorSubtab === 'meta') displayData = inspector.metaTags || [];
    else if (activeInspectorSubtab === 'jsonld') displayData = inspector.jsonLdObjects || [];
    else if (activeInspectorSubtab === 'scripts') displayData = inspector.scriptMatches || [];
    else if (activeInspectorSubtab === 'iframes') displayData = inspector.iframes || [];

    inspectorCode.textContent = JSON.stringify(displayData, null, 2);
  }

  // 12. Stream Diagnostics Modal (/api/probe)
  async function openProbeModal(url, trigger) {
    modalReturnFocus = trigger || document.activeElement;
    probeModal.hidden = false;
    probeLoading.style.display = 'flex';
    probeResults.hidden = true;
    closeModalBtn.focus();

    const referer = currentExtractionData?.metadata?.finalUrl || '';
    if (modalDownloadBtn) {
      modalDownloadBtn.href = '/api/proxy?url=' + encodeURIComponent(url) + '&referer=' + encodeURIComponent(referer) + '&download=1';
    }

    try {
      const res = await fetchWithTimeout('/api/probe?url=' + encodeURIComponent(url) + '&referer=' + encodeURIComponent(referer), {}, 20000);
      const data = (await readJsonSafe(res)) || {};

      probeLoading.style.display = 'none';
      probeResults.hidden = false;

      if (data.error && !data.status) {
        probeStatus.textContent = (data.statusText || 'Failed') + ': ' + data.error;
        probeStatus.style.color = 'var(--danger)';
      } else {
        probeStatus.textContent = (data.status + ' ' + (data.statusText || '')).trim();
        probeStatus.style.color = data.status >= 200 && data.status < 400 ? 'var(--success)' : 'var(--danger)';
      }

      probeContentType.textContent = data.contentType || 'unknown';
      probeSize.textContent = data.formattedSize || 'Unknown size';
      probeRanges.textContent = data.acceptRanges ? 'Supported (Bytes)' : 'Not Advertised';
      probeRanges.style.color = data.acceptRanges ? 'var(--success)' : 'var(--text-muted)';

      if (modalDownloadBtn && data.contentType) {
        const ext = data.contentType.includes('mpegurl') ? 'm3u8' : data.contentType.includes('webm') ? 'webm' : data.contentType.includes('dash') ? 'mpd' : 'mp4';
        modalDownloadBtn.download = 'video.' + ext;
      }

      probeHeadersCode.textContent = JSON.stringify(data.headers || {}, null, 2);
    } catch (err) {
      probeLoading.style.display = 'none';
      probeResults.hidden = false;
      probeStatus.textContent = err && (err.name === 'TimeoutError' || err.name === 'AbortError') ? 'Timed out' : 'Failed';
      probeStatus.style.color = 'var(--danger)';
      probeContentType.textContent = '--';
      probeSize.textContent = '--';
      probeRanges.textContent = '--';
      probeHeadersCode.textContent = String(err);
    }
  }

  function handleExportAllUrls() {
    if (!currentExtractionData || !currentExtractionData.videos || !currentExtractionData.videos.length) {
      showToast('No videos available to export.', 'error');
      return;
    }
    const meta = currentExtractionData.metadata || {};
    const lines = [
      '# VideoFetcher URL Export',
      '# Page Title: ' + (meta.title || 'Untitled'),
      '# Page URL: ' + (meta.finalUrl || meta.requestedUrl),
      '# Extracted At: ' + new Date().toISOString(),
      '# Total Discovered Videos: ' + currentExtractionData.videos.length,
      '',
      '# List of Video Stream URLs (importable into IDM / JDownloader / aria2):',
      ''
    ];

    currentExtractionData.videos.forEach((v, i) => {
      lines.push(i + 1 + '. [' + (v.format || 'unknown').toUpperCase() + '] ' + (v.title || 'Video'));
      lines.push('   URL: ' + v.url);
      lines.push('   Source: ' + v.sourceType + ' (' + v.confidence + '% confidence)');
      if (v.resolution) lines.push('   Resolution: ' + v.resolution);
      lines.push('');
    });

    const blob = new Blob([lines.join('\n')], { type: 'text/plain;charset=utf-8' });
    const blobUrl = URL.createObjectURL(blob);
    const a = document.createElement('a');
    a.href = blobUrl;
    a.download = 'videofetcher_links_' + Date.now() + '.txt';
    document.body.appendChild(a);
    a.click();
    document.body.removeChild(a);
    setTimeout(() => URL.revokeObjectURL(blobUrl), 1000);

    showToast('Exported ' + currentExtractionData.videos.length + ' video URLs to .txt!', 'success');
  }

  function closeModal() {
    probeModal.hidden = true;
    if (modalReturnFocus && typeof modalReturnFocus.focus === 'function') {
      modalReturnFocus.focus();
    }
    modalReturnFocus = null;
  }

  function trapFocus(e) {
    const focusable = probeModal.querySelectorAll('button, a[href], [tabindex]:not([tabindex="-1"])');
    if (!focusable.length) return;
    const first = focusable[0];
    const last = focusable[focusable.length - 1];
    if (e.shiftKey && document.activeElement === first) {
      e.preventDefault();
      last.focus();
    } else if (!e.shiftKey && document.activeElement === last) {
      e.preventDefault();
      first.focus();
    }
  }

  // 13. History Storage
  function initHistory() {
    renderHistory();
  }

  function getHistory() {
    try {
      const raw = localStorage.getItem(HISTORY_STORAGE_KEY);
      const list = raw ? JSON.parse(raw) : [];
      return Array.isArray(list) ? list.filter((i) => i && typeof i.url === 'string') : [];
    } catch {
      return [];
    }
  }

  function saveToHistory(url, title) {
    try {
      const list = getHistory().filter((item) => item.url !== url);
      list.unshift({ url, title: title || url, timestamp: Date.now() });
      if (list.length > 8) list.length = 8;
      localStorage.setItem(HISTORY_STORAGE_KEY, JSON.stringify(list));
    } catch {
      // storage unavailable
    }
    renderHistory();
  }

  function clearHistory() {
    try {
      localStorage.removeItem(HISTORY_STORAGE_KEY);
    } catch {
      // ignore
    }
    renderHistory();
  }

  function renderHistory() {
    const items = getHistory();
    if (items.length === 0) {
      historySection.hidden = true;
      return;
    }

    historySection.hidden = false;
    historyList.innerHTML = '';

    items.forEach((item) => {
      const el = document.createElement('button');
      el.type = 'button';
      el.className = 'history-item';
      el.title = (item.title || item.url) + ' (' + item.url + ')';
      el.textContent = item.title || item.url;
      el.addEventListener('click', () => {
        urlInput.value = item.url;
        updateClearButton();
        clearInputError();
        fetchVideos(item.url);
      });
      historyList.appendChild(el);
    });
  }

  // 14. UI state helpers
  function showLoading(show) {
    loadingState.hidden = !show;
    submitBtn.disabled = show;
    submitBtn.setAttribute('aria-busy', show ? 'true' : 'false');
    submitBtn.querySelector('.btn-text').textContent = show ? 'Fetching…' : 'Fetch Videos';
    submitBtn.querySelector('.spinner').hidden = !show;
  }

  function showError(msg, title, canRetry) {
    errorTitle.textContent = title || 'Fetch failed';
    errorMessage.textContent = msg;
    retryBtn.hidden = !canRetry;
    errorState.hidden = false;
  }

  function hideError() {
    errorState.hidden = true;
  }

  function showToast(msg, kind) {
    toastMessage.textContent = msg;
    toast.classList.remove('toast-error', 'toast-success');
    if (kind === 'error') toast.classList.add('toast-error');
    if (kind === 'success') toast.classList.add('toast-success');
    toast.hidden = false;
    clearTimeout(toastTimer);
    toastTimer = setTimeout(() => {
      toast.hidden = true;
    }, 2800);
  }

  function formatSourceLabel(sourceType) {
    switch (sourceType) {
      case 'html5_video': return 'HTML5 <video>';
      case 'html5_source': return 'HTML5 <source>';
      case 'opengraph': return 'OpenGraph';
      case 'twitter_card': return 'Twitter Card';
      case 'schema_jsonld': return 'Schema.org';
      case 'script_manifest': return 'Script Stream';
      case 'iframe_embed': return 'Iframe Embed';
      case 'anchor_link': return 'Direct Link';
      case 'direct_url': return 'Direct Media URL';
      default: return 'Web Extractor';
    }
  }

  function getFilenameForVideo(video) {
    if (!video) return 'video.mp4';
    const cleanTitle = (video.title || 'video')
      .replace(/[^a-zA-Z0-9_-]/g, '_')
      .replace(/_+/g, '_')
      .replace(/^_|_$/g, '')
      .slice(0, 45);
    const ext = video.format === 'm3u8' ? 'm3u8' : video.format === 'mpd' ? 'mpd' : video.format === 'webm' ? 'webm' : video.format === 'mov' ? 'mov' : 'mp4';
    return (cleanTitle || 'video') + '.' + ext;
  }

  function escapeHtml(str) {
    if (str === undefined || str === null) return '';
    return String(str)
      .replace(/&/g, '&amp;')
      .replace(/</g, '&lt;')
      .replace(/>/g, '&gt;')
      .replace(/"/g, '&quot;')
      .replace(/'/g, '&#039;');
  }

  if (document.readyState === 'loading') {
    document.addEventListener('DOMContentLoaded', init);
  } else {
    init();
  }
})();
