import { LitElement, html, nothing } from 'lit'
import { repeat } from 'lit/directives/repeat.js'

import './components/node-card.js'
import './components/requests.js'
import './components/dashboard-navigation.js'
import { readPreferences, preferencesKey, legacyPreferencesKey } from './components/dashboard-preferences.js'
import { icon } from './components/icons.js'
import { fmt, latCls, summarizePayload } from './components/dashboard-utils.js'

class DashboardSummary extends LitElement {
  static properties = {
    summary: { attribute: false },
  }

  constructor() {
    super()
    this.summary = {
      online: 0,
      totalNodes: 0,
      totalModels: 0,
      totalReqs: 0,
      avgLat: 0,
      avgTps: 0,
    }
  }

  createRenderRoot() {
    return this
  }

  render() {
    const { online, totalNodes, totalModels, totalReqs, avgLat, avgTps } = this.summary
    const metrics = [
      ['nodes', 'green', 'Nodes online', 'Online', online, html`<small>/ ${totalNodes}</small>`],
      ['models', 'blue', 'Total models', 'Models', totalModels],
      ['activity', totalReqs ? 'yellow' : 'blue', 'Active requests', 'Active', totalReqs],
      ['latency', latCls(avgLat), 'Avg. time to first token', 'Avg. TTFT', avgLat ? fmt.duration(avgLat) : '—'],
      ['speed', avgTps ? 'blue' : 'muted', 'Avg. throughput', 'Avg. speed', fmt.tps(avgTps), html`<small>tok/s</small>`],
    ]

    return html`
      <dl class="summary">
        ${metrics.map(([name, tone, label, shortLabel, value, unit]) => html`
          <div class="stat ${tone}">
            <dt title=${label}>
              <span class="stat-icon">${icon(name, 19)}</span>
              <span class="stat-label">${label}</span>
              <span class="stat-short" aria-hidden="true">${shortLabel}</span>
            </dt>
            <dd>${value}${unit}</dd>
          </div>
        `)}
      </dl>
    `
  }
}

globalThis.customElements.define('dashboard-summary', DashboardSummary)

export class RouterDashboard extends LitElement {
  static properties = {
    settingsSection: { state: true },
    dirtySettingsSections: { state: true },
    preferences: { state: true },
    wsState: { state: true },
    nodeSearch: { state: true },
    payload: { state: true },
    selectedRequestId: { state: true },
    drawerOpen: { state: true },
    scanInProgress: { state: true },
    rescanMessage: { state: true },
    _forceOverride: { state: true },
    _clearingOverride: { state: true },
  }

  constructor() {
    super()
    this.dirtySettingsSections = []
    this.preferences = readPreferences()
    this._navigate = () => {
      const [view, section = 'routing'] = location.hash.split('/')
      const openSettings = view === '#settings'
      if (openSettings && this.settingsSection == null) {
        this.closeDrawer()
        this.querySelector('settings-view')?.load()
      }
      this.settingsSection = openSettings ? section : null
      if (openSettings) this._visitedSettings = true
      document.title = `WoLper · ${openSettings ? 'Settings' : 'Dashboard'}`
    }
    this._syncPreferences = event => {
      if (event.key === preferencesKey || event.key === legacyPreferencesKey || event.key === null) {
        this.preferences = readPreferences()
      }
    }
    this.wsState = 'connecting'
    this.nodeSearch = ''
    this.payload = { timestamp: 0, nodes: {}, requests: [], scan: {}, cloudUsage: null }
    this.selectedRequestId = null
    this.drawerOpen = false
    this.scanInProgress = false
    this.rescanMessage = ''
    this._forceOverride = null  // { model, expiresAt } | null
    this._clearingOverride = false
    this.ws = null
    this.retryTimer = null
  }

  // Re-run microlighter syntax highlighting after lit re-renders
  // (CSS Custom Highlights don't survive DOM updates).
  updated() {
    this.dispatchEvent(
      new Event('syntax-highlight', { bubbles: true, composed: true }),
    )
  }

  createRenderRoot() {
    return this
  }

  connectedCallback() {
    super.connectedCallback()
    this._navigate()
    globalThis.addEventListener('hashchange', this._navigate)
    globalThis.addEventListener('storage', this._syncPreferences)
    this.connect()
    globalThis.addEventListener('scroll', this.updateSection, { passive: true })
    globalThis.addEventListener('hashchange', this.updateSection)
    // Listen for force-model-set from node-card children (bubbled)
    this.addEventListener('force-model-set', (e) => {
      this._forceOverride = { model: e.detail.model, expiresAt: e.detail.expiresAt }
    })
    this.addEventListener('force-model-cleared', () => {
      this._forceOverride = null
    })
  }

  disconnectedCallback() {
    super.disconnectedCallback()
    globalThis.removeEventListener('hashchange', this._navigate)
    globalThis.removeEventListener('storage', this._syncPreferences)
    globalThis.removeEventListener('scroll', this.updateSection)
    globalThis.removeEventListener('hashchange', this.updateSection)
    this.sectionObserver?.disconnect()
    if (this.retryTimer) clearTimeout(this.retryTimer)
    clearTimeout(this.rescanTimer)
    clearInterval(this.#hydrateTimer)
    if (this.ws) this.ws.close()
  }

  firstUpdated() {
    this.nav = this.querySelector('.section-nav')
    this.requestsSection = this.querySelector('#requests')
    this.nodesSection = this.querySelector('#nodes')
    this.sectionObserver = new ResizeObserver(this.updateSection)
    this.sectionObserver.observe(this.querySelector('main'))
    this.sectionObserver.observe(this.requestsSection)
  }

  updateSection = () => {
    if (!this.nav?.offsetWidth) return
    const { innerHeight, scrollY, location } = globalThis
    const threshold = innerHeight * 0.3
    const requestsTop = this.requestsSection.getBoundingClientRect().top
    const nodesTop = this.nodesSection.getBoundingClientRect().top
    const atBottom = scrollY + innerHeight >= this.ownerDocument.documentElement.scrollHeight - 1
    let current = '#overview'
    if (scrollY > 0) {
      // Short lists can put both anchors at the same final scroll position.
      if (atBottom && requestsTop > 0 && location.hash === '#requests') current = '#requests'
      else if (atBottom || nodesTop <= threshold) current = '#nodes'
      else if (requestsTop <= threshold) current = '#requests'
    }
    if (this.nav.querySelector('[aria-current]')?.hash === current) return
    for (const link of this.nav.children) {
      if (link.hash === current) link.setAttribute('aria-current', 'location')
      else link.removeAttribute('aria-current')
    }
  }

  connect() {
    const protocol = globalThis.location.protocol === 'https:' ? 'wss' : 'ws'
    this.ws = new globalThis.WebSocket(`${protocol}://${globalThis.location.host}/ws`)

    this.ws.onopen = () => { this.wsState = 'connected' }

    this.ws.onclose = () => {
      if (!this.isConnected) return
      this.wsState = 'reconnecting'
      this.retryTimer = setTimeout(() => this.connect(), 3000)
    }

    this.ws.onerror = () => { this.wsState = 'disconnected' }

    this.ws.onmessage = (event) => {
      try {
        const message = JSON.parse(event.data)
        if (message.type === 'inventory') {
          this.payload = message.data
          // Keep override banner in sync with server-side truth from WS payload
          this._forceOverride = message.data.forceOverride ?? null
          if (
            this.selectedRequestId &&
            !this.requests.some((request) => request.requestId === this.selectedRequestId)
          ) {
            this.closeDrawer()
          }
        }
      } catch {
        // Ignore malformed payloads from the socket.
      }
    }
  }

  get nodes() {
    return Object.values(this.payload.nodes || {})
  }

  get requests() {
    return this.payload.requests || []
  }

  get summary() {
    return summarizePayload(this.nodes)
  }

  get scanStatus() {
    const scan = this.payload.scan || {}
    if (!Number.isFinite(scan.lastScanAgo)) return 'Last scan unavailable'
    if (scan.lastScanAgo < 0) return 'Never scanned'
    if (scan.lastScanAgo < 1000) return 'Scanned just now'
    return `Scanned ${this._formatTime(scan.lastScanAgo)} ago`
  }

  _formatTime(ms) {
    const sec = Math.floor(ms / 1000)
    if (sec < 60) return `${sec}s`
    const min = Math.floor(sec / 60)
    if (min < 60) return `${min}m`
    const hr = Math.floor(min / 60)
    return `${hr}h`
  }

  get selectedRequest() {
    const base = this.requests.find(
      (request) => request.requestId === this.selectedRequestId,
    )
    if (!base) {
      this.#hydratedRequest = null
      return null
    }
    if (!base.hasMessages) return base
    // WS broadcasts omit messageList; the hydrated copy (fetched once plus a
    // light refresh while the drawer is open) carries the full thread.
    return this.#hydratedRequest
      && this.#hydratedRequest.requestId === base.requestId
      ? { ...base, ...this.#hydratedRequest }
      : base
  }

  #hydratedRequest = null
  #hydrateTimer = null

  openRequest(requestId) {
    this.selectedRequestId = requestId
    this.drawerOpen = true
    this.#scheduleHydration()
  }

  closeDrawer() {
    this.drawerOpen = false
    this.selectedRequestId = null
    if (this.#hydrateTimer) {
      clearInterval(this.#hydrateTimer)
      this.#hydrateTimer = null
    }
  }

  async #scheduleHydration() {
    if (this.#hydrateTimer) {
      clearInterval(this.#hydrateTimer)
      this.#hydrateTimer = null
    }
    const requestId = this.selectedRequestId
    await this.#hydrateSelected()
    if (!this.drawerOpen || this.selectedRequestId !== requestId || this.#hydrateTimer) return
    // Keep the open drawer fresh (streaming captures, attempt updates). The
    // single-entry REST response is small compared to the full list.
    this.#hydrateTimer = setInterval(() => {
      if (!this.drawerOpen) return
      this.#hydrateSelected()
    }, 2000)
  }

  async #hydrateSelected() {
    const requestId = this.selectedRequestId
    if (!requestId) return
    try {
      const response = await fetch(
        `/admin/requests/${encodeURIComponent(requestId)}`,
        // Admin payloads are per-process state (routing decisions, message
        // threads) — never let the browser serve a stale 304 from its cache.
        { cache: 'no-store' },
      )
      if (!response.ok) return
      const detail = await response.json()
      if (detail?.requestId !== requestId) return
      if (requestId !== this.selectedRequestId) return
      this.#hydratedRequest = detail
      this.requestUpdate()
    } catch {
      // WS still delivers metadata; hydration is best-effort
    }
  }

  onRescanClick = async () => {
    if (this.scanInProgress) return
    clearTimeout(this.rescanTimer)
    this.scanInProgress = true
    this.rescanMessage = ''
    try {
      const response = await fetch('/admin/discovery/scan-now', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
      })
      if (!response.ok) throw new Error(`Scan failed: ${response.statusText}`)
      const result = await response.json()
      this.rescanMessage = `Scan complete: ${result.nodeCount} nodes found`
      this.rescanTimer = setTimeout(() => { this.rescanMessage = '' }, 3000)
    } catch (err) {
      this.rescanMessage = `Scan error: ${err.message}`
      this.rescanTimer = setTimeout(() => { this.rescanMessage = '' }, 5000)
    } finally {
      this.scanInProgress = false
    }
  }

  async _clearForceOverride() {
    if (this._clearingOverride) return
    this._clearingOverride = true
    try {
      const response = await fetch('/admin/force-model', { method: 'DELETE' })
      if (response.ok) this._forceOverride = null
    } catch {
      // WS will sync state on next tick anyway
    } finally {
      this._clearingOverride = false
    }
  }

  handleRequestSelected(event) {
    this.openRequest(event.detail.requestId)
  }

  _renderForceOverrideBanner() {
    if (!this._forceOverride) return ''
    const { model, expiresAt } = this._forceOverride
    const remainingMs = expiresAt - Date.now()
    const remainingMin = Math.floor(remainingMs / 1000 / 60)
    const ttlLabel = remainingMs <= 0
      ? 'expired'
      : remainingMin < 1
        ? '<1m'
        : `~${remainingMin}m`
    return html`
      <div class="force-override-banner">
        <span class="force-override-icon">▶</span>
        <span class="force-override-label">
          Next request forced to <strong>${model}</strong>
          <span class="force-override-ttl"> &mdash; expires in ${ttlLabel}</span>
        </span>
        <button
          class="force-override-cancel"
          ?disabled=${this._clearingOverride}
          @click=${this._clearForceOverride}
          title="Cancel forced model override"
        >Cancel</button>
      </div>
    `
  }

  renderScanControls() {
    const scanning = this.scanInProgress || this.payload.scan?.inProgress
    return html`
      <div class="scan-status">
        <span class="scan-text">${this.scanStatus}</span>
        <button
          class="rescan-btn"
          @click=${this.onRescanClick}
          ?disabled=${scanning}
          title="Scan the network for Ollama nodes"
        >
          ${icon('rescan', 17)} ${scanning ? 'Scanning…' : 'Rescan'}
        </button>
        <div role="status" class="rescan-message ${this.rescanMessage.startsWith('Scan error') ? 'red' : 'green'}">${this.rescanMessage}</div>
      </div>
    `
  }

  render() {
    const settingsOpen = this.settingsSection != null
    const nodes = this.preferences.showOfflineNodes ? this.nodes : this.nodes.filter(node => node.reachable)
    const query = this.nodeSearch.trim().toLowerCase()
    const updatedAt = this.payload.timestamp ? new Date(this.payload.timestamp).toLocaleTimeString() : ''
    const live = this.wsState === 'connected'
    const status = {
      connected: 'Live',
      connecting: 'Connecting…',
      reconnecting: 'Reconnecting…',
      disconnected: 'Disconnected',
    }

    return html`
      <header id="dashboard">
        <div class="topbar" id="overview">
          <div class="logo">
            <img src="/dashboard-assets/wolper.png" alt="" width="44" height="44" />
            WoLper
          </div>
          <dashboard-navigation
            .section=${this.settingsSection}
            .dirtySections=${this.dirtySettingsSections}
            .scanControls=${this.renderScanControls()}
          ></dashboard-navigation>
          <div class="connection">
            ${updatedAt ? html`
              <span class="updated">
                ${icon('clock', 15)}
                Updated ${updatedAt}
              </span>` : ''}
            <span class="ws-status ${live ? 'live' : ''}" role="status" title=${status[this.wsState]}>
              <span class="ws-status-label">${status[this.wsState]}</span>
            </span>
          </div>
        </div>
      </header>

      <main ?hidden=${settingsOpen}>
        <div class="overview">
          <h1>Dashboard</h1>
          ${this.renderScanControls()}
        </div>
        ${this._renderForceOverrideBanner()}
        <dashboard-summary .summary=${this.summary}></dashboard-summary>

        <request-panel id="requests"
          .requests=${this.requests}
          .pageSize=${this.preferences.requestsPerPage}
          .showPreviews=${this.preferences.showRequestPreviews}
          .selectedRequestId=${this.selectedRequestId}
          .drawerOpen=${this.drawerOpen}
          @request-selected=${this.handleRequestSelected}
        ></request-panel>

        <section id="nodes" class="inventory" aria-labelledby="nodes-title">
          <div class="inventory-head">
            <h2 id="nodes-title">Nodes <span class="count">${nodes.length}${query ? ' total' : ''}</span></h2>
            ${nodes.length || query ? html`
              <label class="node-search">
                ${icon('search', 16)}
                <input type="search" aria-label="Search nodes and models"
                  placeholder="Search nodes or models" .value=${this.nodeSearch}
                  @input=${e => { this.nodeSearch = e.target.value }} />
              </label>` : ''}
          </div>
          <div class="nodes">
            ${repeat(nodes, node => node.host, node => html`
              <node-card
                .node=${node}
                .query=${query}
                .forcedModel=${this._forceOverride?.model ?? null}
                .cloudUsage=${node.cloud ? this.payload.cloudUsage : null}
              ></node-card>
            `)}
            ${!nodes.length && this.nodes.length ? html`
              <div class="empty panel">Offline nodes are hidden by your display preferences.</div>
            ` : !nodes.length ? html`
              <div class="empty panel">
                <span class="empty-icon">${icon('nodes', 26)}</span>
                <strong>${this.payload.timestamp ? 'No nodes found' : 'Waiting for inventory'}</strong>
                ${this.payload.timestamp ? html`
                  <p>Start Ollama on your network and select Rescan.</p>
                  <p>For OpenAI-compatible servers, set <code>OPENAI_NODES</code> and restart WoLper.</p>
                ` : ''}
              </div>` : query ? html`
                <div class="empty panel no-results">
                  <strong>No matching nodes or models</strong>
                  <button @click=${() => { this.nodeSearch = '' }}>Clear search</button>
                </div>` : ''}
          </div>
        </section>
        ${updatedAt ? html`
          <footer>Updated ${updatedAt}</footer>` : ''}
      </main>

      <nav class="section-nav" aria-label="Dashboard sections" ?hidden=${settingsOpen}>
        <a href="#overview">${icon('overview', 19)} Overview</a>
        <a href="#requests">${icon('activity', 19)} Requests</a>
        <a href="#nodes">${icon('nodes', 19)} Nodes</a>
      </nav>

      ${this._visitedSettings ? html`<main class="settings-main" ?hidden=${!settingsOpen}>
        <settings-view .section=${this.settingsSection ?? 'routing'} .preferences=${this.preferences}
          @settings-draft-change=${event => { this.dirtySettingsSections = event.detail }}
          @preferences-saved=${event => { this.preferences = event.detail }}></settings-view>
      </main>` : nothing}

      <unified-request-drawer
        .open=${this.drawerOpen}
        .request=${this.selectedRequest}
        @drawer-close=${this.closeDrawer}
      ></unified-request-drawer>
    `
  }
}

globalThis.customElements.define('router-dashboard', RouterDashboard)
