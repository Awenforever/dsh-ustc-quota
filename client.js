window.__ModuleLoader__.load({
  id: 'dsh-ustc-quota',
  factory(require) {
    const React = require('react');
    const h = React.createElement;
    let ReactDOM = null;
    try { ReactDOM = require('react-dom'); } catch { ReactDOM = null; }
    const NS = 'dsh-ustc-quota';
    const SLOT = 'sidebar.footer.action';
    const SESSION_SLOT = 'conversation.composer.dock';
    const SESSION_PROBE_ID = 'ustc-quota-session-probe';
    const ENDPOINT = 'plugins/dsh-ustc-quota/snapshot';
    // Concurrency pressure lives in the pool plugin; the card colours its key labels
    // with it when that plugin is installed and stays untouched when it is not.
    // The standalone pool plugin is retired; its state endpoint no longer exists.
    const POOL_ENDPOINT = '';
    const DOCK_HINT_DISMISS_KEY = 'dsh-ustc-quota.dockHintDismissed';
    const KEY_LABEL_FONT = "Consolas, 'DejaVu Sans Mono', 'Liberation Mono', monospace";

    /** Pressure → colour for the key label only; null means "leave the theme alone". */
    function poolPressureColor(state) {
      if (!state || typeof state !== 'object') return null;
      if (state.enabled === false) return null;
      const inflight = Number.isFinite(state.inflight) ? state.inflight : 0;
      const cap = Number.isFinite(state.concurrency) && state.concurrency > 0 ? state.concurrency : 8;
      // Nothing in flight means nothing to show: keep the theme colour so the card looks
      // exactly like it did before the pool existed.
      if (inflight === 0) return null;
      const load = inflight / cap;
      if (load < 0.5) return 'var(--dsw-alias-state-success-primary, #22c55e)';
      if (inflight < cap) return 'var(--dsw-alias-state-warn-primary, #d97706)';
      return 'var(--dsw-alias-state-error-primary, #ef4444)';
    }

    function poolPressureTitle(state, t) {
      if (!state || typeof state !== 'object') return null;
      const inflight = Number.isFinite(state.inflight) ? state.inflight : 0;
      if (inflight === 0) return null;
      const cap = Number.isFinite(state.concurrency) && state.concurrency > 0 ? state.concurrency : 8;
      const label = typeof t === 'function' ? t('concurrencyPressure') : 'Concurrency';
      return `${label} ${inflight}/${cap}`;
    }
    const UPDATE_ENDPOINT = 'plugins/dsh-ustc-quota/update';
    const UPDATE_APPLY_ENDPOINT = 'plugins/dsh-ustc-quota/update/apply';
    const WINDOW_IDS = ['3h', '12h', '24h'];
    // Canvas text metrics: measuring the column widths must never touch the DOM.
    // A hidden span + getBoundingClientRect() per value forces a synchronous layout
    // of the whole conversation DOM (tens of thousands of nodes) on every render.
    let quotaMeasureCtx = null;
    const MEASURE_FONT_FALLBACK = 'system-ui, -apple-system, "Segoe UI", Roboto, sans-serif';
    function measureTextPx(text, sizePx, weight, family) {
      try {
        if (quotaMeasureCtx === null) {
          quotaMeasureCtx = typeof document === 'undefined' ? false : document.createElement('canvas').getContext('2d');
        }
        if (!quotaMeasureCtx) return 0;
        quotaMeasureCtx.font = String(weight) + ' ' + String(sizePx) + 'px ' + (family || MEASURE_FONT_FALLBACK);
        return quotaMeasureCtx.measureText(String(text)).width;
      } catch {
        return 0;
      }
    }
    /** The last snapshot any card instance painted; survives a remount. */
    let lastSnapshotBody = null
    const CLIENT_VERSION = '3.35.0';
    const UPDATE_INTERVAL_MS = 24 * 60 * 60 * 1000;
    const CLIENT_VERSION_KEY = `${NS}:client-version`;
    const CLIENT_RELOAD_KEY = `${NS}:client-reload`;
    const HOST_VERSION_KEY = `${NS}:host-version-reload`;

    function readDshVersion() {
      try {
        const release = window.__DSH_BOOT__ && window.__DSH_BOOT__.release;
        return release && typeof release.version === 'string' ? release.version : '';
      } catch {
        return '';
      }
    }

    function dshSupportsHotUpdate(version) {
      const match = /^v?(\d+)\.(\d+)\.(\d+)/.exec(String(version || ''));
      if (!match) return false;
      const major = Number(match[1]);
      const minor = Number(match[2]);
      const patch = Number(match[3]);
      return major > 0 || minor > 2 || (minor === 2 && patch >= 2);
    }

    const DSH_VERSION = readDshVersion();
    const DSH_HOT_UPDATE = dshSupportsHotUpdate(DSH_VERSION);

    let clientCtx = null;
    let activeSessionId = null;
    let holdHostReload = false;
    const activeSessionListeners = new Set();

    function setActiveSession(id) {
      if (activeSessionId === id) return;
      activeSessionId = id;
      for (const listener of activeSessionListeners) listener();
    }

    function clearActiveSession(id) {
      if (activeSessionId !== id) return;
      activeSessionId = null;
      for (const listener of activeSessionListeners) listener();
    }

    function subscribeActiveSession(listener) {
      activeSessionListeners.add(listener);
      return () => activeSessionListeners.delete(listener);
    }

    function getActiveSession() {
      return activeSessionId;
    }

    // A split-view host renders one conversation.composer.dock per pane. The
    // session id alone cannot tell which pane has focus, so each probe renders
    // a tiny hidden marker and a document-level focus/pointer resolver picks
    // the pane whose DOM contains the event target. This deliberately avoids
    // depending on a specific split plugin's class names or state.
    const sessionProbes = new Map();
    let sessionProbeListening = false;
    let sessionProbeObserver = null;

    function nearestCommonAncestor(a, b) {
      const seen = new Set();
      for (let node = a; node; node = node.parentElement) seen.add(node);
      for (let node = b; node; node = node.parentElement) {
        if (seen.has(node)) return node;
      }
      return null;
    }

    function elementDepth(node) {
      let depth = 0;
      for (let current = node; current; current = current.parentElement) depth += 1;
      return depth;
    }

    function hasOtherSessionMarker(container, sessionId) {
      for (const [otherId, markers] of sessionProbes) {
        if (otherId === sessionId) continue;
        for (const marker of markers) {
          if (container.contains(marker)) return true;
        }
      }
      return false;
    }

    function resolveSessionForTarget(target) {
      if (!target || target.nodeType !== 1 || typeof document === 'undefined') return null;
      let best = null;
      for (const [id, markers] of sessionProbes) {
        for (const marker of markers) {
          const common = nearestCommonAncestor(marker, target);
          if (!common || common === document.body || common === document.documentElement) continue;
          // If the common ancestor also contains another session's marker, the
          // target is in a shared container (split shell/toolbar), not a pane.
          if (hasOtherSessionMarker(common, id)) continue;
          const depth = elementDepth(common);
          if (!best || depth > best.depth) best = { id, depth };
        }
      }
      return best ? best.id : null;
    }

    function findExplicitFocusedSession() {
      for (const [id, markers] of sessionProbes) {
        for (const marker of markers) {
          for (let node = marker.parentElement; node && node !== document.body; node = node.parentElement) {
            const focused = node.getAttribute && node.getAttribute('data-focused');
            const selected = node.getAttribute && node.getAttribute('aria-selected');
            if (focused === 'true' || selected === 'true') return id;
          }
        }
      }
      return null;
    }

    function syncFocusedSession() {
      const explicit = findExplicitFocusedSession();
      if (explicit) {
        setActiveSession(explicit);
        return;
      }
      if (typeof document !== 'undefined' && document.activeElement) {
        const focused = resolveSessionForTarget(document.activeElement);
        if (focused) setActiveSession(focused);
      }
    }

    function handleSessionFocusEvent(event) {
      const id = resolveSessionForTarget(event.target);
      if (id) setActiveSession(id);
    }

    function ensureSessionProbeListeners() {
      if (sessionProbeListening || typeof document === 'undefined') return;
      sessionProbeListening = true;
      document.addEventListener('focusin', handleSessionFocusEvent, true);
      document.addEventListener('pointerdown', handleSessionFocusEvent, true);
      if (typeof MutationObserver !== 'undefined') {
        sessionProbeObserver = new MutationObserver(() => {
          const explicit = findExplicitFocusedSession();
          if (explicit) setActiveSession(explicit);
        });
        sessionProbeObserver.observe(document.body, {
          subtree: true,
          attributes: true,
          attributeFilter: ['data-focused', 'aria-selected'],
        });
      }
    }

    function releaseSessionProbeListeners() {
      if (!sessionProbeListening || typeof document === 'undefined') return;
      sessionProbeListening = false;
      document.removeEventListener('focusin', handleSessionFocusEvent, true);
      document.removeEventListener('pointerdown', handleSessionFocusEvent, true);
      if (sessionProbeObserver) {
        sessionProbeObserver.disconnect();
        sessionProbeObserver = null;
      }
    }

    function registerSessionProbe(id, marker) {
      let markers = sessionProbes.get(id);
      if (!markers) {
        markers = new Set();
        sessionProbes.set(id, markers);
      }
      markers.add(marker);
      ensureSessionProbeListeners();
      if (activeSessionId === null) setActiveSession(id);
      syncFocusedSession();
      return () => {
        const current = sessionProbes.get(id);
        if (current) {
          current.delete(marker);
          if (current.size === 0) sessionProbes.delete(id);
        }
        if (activeSessionId === id && !sessionProbes.has(id)) {
          const next = sessionProbes.keys().next();
          if (!next.done) setActiveSession(next.value);
          else clearActiveSession(id);
        }
        if (sessionProbes.size === 0) releaseSessionProbeListeners();
      };
    }

    const zh = {
      title: 'USTC 词元额度',
      updatedLabel: '更新于',
      refresh: '刷新',
      moveToRight: '移到右侧',
      moveToLeft: '移到左侧',
      loading: '加载中…',
      noProviders: '未发现 USTC 模型厂商',
      noProvidersHint: '请检查模型设置中 baseURL 为 api.llm.ustc.edu.cn',
      tokenworksNotReady: '词元工坊未登录',
      tokenworksNotReadyHint: '登录词元工坊后会自动读取学校模型额度',
      tokenworksRow: '词元',
      default: '默认',
      currentKey: '当前对话使用',
      nextReset: '下一次重置',
      versionCheck: '点击检查更新',
      updateChecking: '检查中…',
      updateUpToDate: '已是最新',
      updateFailed: '检查失败',
      updateAvailable: '发现新版本',
      updateTitle: '更新 USTC 词元额度',
      preinstallWarningTitle: '升级前必读：DSH client-module 缓存问题尚未修复',
      preinstallWarning: 'DSH Desktop 0.2.1-rc.3 引入的 client-modules 增量扫描缓存问题，在当前 DSH 版本仍未确认修复。升级本插件后必须完全退出并重新打开 DSH；仅刷新页面可能不够。若升级后启动崩溃，请使用 DSH 崩溃对话框中的“重启”或“退出”。全新安装不需要这一步。',
      updateCurrent: '当前版本',
      updateLatest: '最新版本',
      updateNotes: '更新说明',
      updateReleaseLink: '查看发布说明',
      updateNow: '安装更新',
      updateCancel: '取消',
      updateApplying: '正在更新…',
      updateApplied: '更新已安装。',
      updateRestart: '已安装，需要完全退出并重新打开 DSH 才能生效',
      updateRestartPrompt: '更新已安装。请完全退出 DSH 并重新打开；仅刷新页面或等待自动刷新不会清空 DSH 的 client-module 启动缓存。',
      updateHotReload: '更新已安装，DSH 会热重载插件；若卡片仍是旧版本，刷新页面即可，不需要完整重启。',
      updateClose: '关闭',
      restartAfterUpdate: '插件已更新，请完全退出并重开 DSH',
      restartAfterUpdateHint: '更新已安装。仅刷新页面不会清空 DSH 的 client-module 启动缓存；请完全退出 DSH 后重新打开。',
      updateProviderOfficial: '通过 DSH 官方插件更新接口（预览）',
      updateProviderManager: '通过 DSH 插件管理器（预览接口）',
      updateProviderManual: '当前载体没有可用的直接更新接口，请在插件页填入下面的 spec',
      updateNoProvider: '当前载体不支持直接更新，请手动安装',
      updateCopy: '复制 spec',
      updateCopied: '已复制',
      resetting: '重置中…',
      notConfigured: '未配置',
      unknownUsage: '用量未知',
      stale: '上次查询',
      staleData: '数据可能已过期',
      limited: '已达限额',
      quotaUnknown: '额度未知',
      keyBlocked: '已屏蔽',
      rateLimited: '被限流（请求数），暂时不可用',
      blockKey: '屏蔽这个 key',
      unblockKey: '恢复这个 key',
    concurrencyPressure: '并发',
      retry: '重试',
      unavailable: '额度服务不可用',
      invalidResponse: '响应格式错误',
      warnings: '配置提示',
      window3h: '3h',
      window12h: '12h',
      window24h: '24h',
      resetAt: '重置',
      remaining: '剩余',
      sourceKey: '密钥级',
      sourceUser: '用户级',
      sourceCache: '上次查询',
      sourceDerived: '按 12h 反推',
      dockHint: '配合 dsh-panel-dock 停靠到右侧，或点击卡片内左上角 logo 安装 →',
      dockHintClose: '关闭提示',
      dockDialogTitle: '把卡片停靠到对话右侧',
      dockDialogLead: 'dsh-panel-dock 是可选配套插件：把额度卡片停靠到对话右侧的独立列，记住你选的左右位置，并与其他卡片共用外框。它本身没有需要配置的选项；不安装时卡片仍在这里，功能完全一样。',
      dockDialogPrimary: '安装 dsh-panel-dock',
      dockDialogInstalling: '正在安装…',
      dockDialogInstalled: '已安装 dsh-panel-dock。若卡片还没停靠过去，请稍候或刷新页面。',
      dockDialogFailed: '安装失败',
      dockDialogManual: '手动安装：设置 → 插件 → 安装 bundle → dsh-panel-dock',
      dockDialogReadme: '查看 README',
      dockDialogClose: '关闭',
      inflightLabel: '在途',
      rpmWindowLabel: '近60s请求',
      'error.no-key': '未配置密钥',
      'error.unauthorized': '额度查询被上游拒绝（401/403）',
      'error.rate-limited': '请求过于频繁',
      'error.timeout': '查询超时',
      'error.network': '网络错误',
      'error.invalid-response': '响应格式错误',
      'error.server-error': '服务端错误',
      'error.http-error': '查询失败',
      'error.tokenworks-error': '词元工坊额度查询失败',
      'error.tokenworks-not-ready': '请先登录词元工坊',
      'error.unknown': '查询失败',
    };

    const en = {
      title: 'USTC token quota',
      updatedLabel: 'Updated',
      refresh: 'Refresh',
      moveToRight: 'Move to the right',
      moveToLeft: 'Move to the left',
      loading: 'Loading…',
      noProviders: 'No USTC providers found',
      noProvidersHint: 'Check that a model provider uses baseURL api.llm.ustc.edu.cn',
      tokenworksNotReady: 'TokenWorks is not signed in',
      tokenworksNotReadyHint: 'Sign in to TokenWorks to load school model quota',
      tokenworksRow: 'Tokens',
      staleData: 'Data may be stale',
      default: 'default',
      currentKey: 'used by this conversation',
      nextReset: 'next reset',
      versionCheck: 'check for updates',
      updateChecking: 'Checking…',
      updateUpToDate: 'Up to date',
      updateFailed: 'Update check failed',
      updateAvailable: 'Update available',
      updateTitle: 'Update USTC token quota',
      preinstallWarningTitle: 'Upgrade warning: the DSH client-module cache issue remains',
      preinstallWarning: 'The client-modules incremental-scan cache issue introduced in DSH Desktop 0.2.1-rc.3 is not confirmed fixed in the current DSH release. After upgrading this plugin, fully quit and reopen DSH; a page refresh may not be enough. If DSH crashes on startup, use Restart or Quit in the DSH crash dialog. A fresh install does not need this step.',
      updateCurrent: 'Current',
      updateLatest: 'Latest',
      updateNotes: 'Release notes',
      updateReleaseLink: 'View release notes',
      updateNow: 'Install update',
      updateCancel: 'Cancel',
      updateApplying: 'Updating…',
      updateApplied: 'Update installed.',
      updateRestart: 'Installed; fully quit and reopen DSH to apply it',
      updateRestartPrompt: "Update installed. Fully quit and reopen DSH; a page refresh or automatic reload will not clear DSH's client-module boot cache.",
      updateHotReload: 'Update installed. DSH will hot-reload the plugin; if the card still shows the old version, refresh the page — a full restart is not required.',
      updateClose: 'Close',
      restartAfterUpdate: 'Plugin updated — fully quit and reopen DSH',
      restartAfterUpdateHint: 'The update is installed. A page refresh will not clear DSH client-module boot cache; fully quit and reopen DSH.',
      updateProviderOfficial: 'Via the DSH official plugin update API (preview)',
      updateProviderManager: 'Via the DSH plugin manager (preview API)',
      updateProviderManual: 'This carrier has no direct update API; paste the spec below into the plugin page',
      updateNoProvider: 'Direct update is unavailable; install manually',
      updateCopy: 'Copy spec',
      updateCopied: 'Copied',
      resetting: 'Resetting…',
      notConfigured: 'not set',
      unknownUsage: 'usage unknown',
      stale: 'last check',
      limited: 'limit reached',
      quotaUnknown: 'Quota unknown',
      keyBlocked: 'Blocked',
      rateLimited: 'Rate limited (requests) — temporarily unusable',
      blockKey: 'Block this key',
      unblockKey: 'Unblock this key',
    concurrencyPressure: 'Concurrency',
      retry: 'Retry',
      unavailable: 'Quota service unavailable',
      invalidResponse: 'Invalid response',
      warnings: 'Configuration notice',
      window3h: '3h',
      window12h: '12h',
      window24h: '24h',
      resetAt: 'resets',
      remaining: 'remaining',
      sourceKey: 'key-level',
      sourceUser: 'user-level',
      sourceCache: 'cached',
      sourceDerived: 'derived from 12h',
      dockHint: 'Better with dsh-panel-dock — or click the card\'s top-left logo to install →',
      dockHintClose: 'Dismiss hint',
      dockDialogTitle: 'Dock this card beside the conversation',
      dockDialogLead: 'dsh-panel-dock is an optional companion: it docks this quota card in a column beside the conversation, remembers which side you chose, and gives every card one shared frame. It has nothing to configure; without it the card stays here and works the same.',
      dockDialogPrimary: 'Install dsh-panel-dock',
      dockDialogInstalling: 'Installing…',
      dockDialogInstalled: 'dsh-panel-dock is installed. If the card has not docked yet, wait a moment or refresh the page.',
      dockDialogFailed: 'Install failed',
      dockDialogManual: 'Manual install: Settings → Plugins → install bundle → dsh-panel-dock',
      dockDialogReadme: 'README',
      dockDialogClose: 'Close',
      inflightLabel: 'in flight',
      rpmWindowLabel: 'requests/60s',
      'error.no-key': 'No API key configured',
      'error.unauthorized': 'Quota query rejected by upstream (401/403)',
      'error.rate-limited': 'Rate limited',
      'error.timeout': 'Query timed out',
      'error.network': 'Network error',
      'error.invalid-response': 'Invalid response',
      'error.server-error': 'Server error',
      'error.http-error': 'Query failed',
      'error.tokenworks-error': 'TokenWorks quota query failed',
      'error.tokenworks-not-ready': 'Sign in to TokenWorks first',
      'error.unknown': 'Query failed',
    };

    const STYLE = {
      root: {
        width: '100%',
        minWidth: 0,
        boxSizing: 'border-box',
        // No flex/order/margin here: the card is content, and whoever hosts it owns
        // placement and spacing. The dockless fallback re-adds the footer layout.
        display: 'flex',
        flexDirection: 'column',
        gap: 5,
        fontSize: 11,
        lineHeight: 1.3,
        color: 'var(--dsw-alias-label-secondary)',
        fontVariantNumeric: 'tabular-nums',
      },
      /**
       * Surface for the dockless fallback only.
       *
       * dsh-panel-dock wraps every registered card in its own frame (background, 1px
       * border, 12px radius, shadow) and flattens our direct child's surface properties
       * with !important, so painting our own is a wasted layer that can also drift from
       * the other cards. The fallback still needs it because nothing frames it.
       */
      surface: {
        padding: '10px 9px 8px',
        border: '1px solid var(--dsw-alias-border-l1)',
        borderRadius: 12,
        background: 'var(--dsw-alias-bg-layer-1)',
        boxShadow: '0 3px 12px rgba(0, 0, 0, 0.16)',
      },
      rootDocked: {
        // The docked card is a tinted plate on the conversation's white margin, while the
        // sidebar card is a white plate on a tinted sidebar. Same shadow geometry, but the
        // black-based cast reads as a dirty smear in the narrow gap between two plates, so
        // the docked variant uses a lighter, cooler cast of the same shape.
        background: 'var(--dsw-specific-sidebar-fill, var(--dsw-alias-bg-module-platform))',
        boxShadow: '0 3px 12px rgba(15, 23, 42, 0.06)',
      },
      header: {
        display: 'flex',
        alignItems: 'center',
        gap: 6,
        minWidth: 0,
      },
      title: {
        fontWeight: 700,
        color: 'var(--dsw-alias-label-primary)',
        fontSize: 13,
        letterSpacing: '-0.01em',
        whiteSpace: 'nowrap',
      },
      brandButton: {
        display: 'inline-flex',
        alignItems: 'center',
        justifyContent: 'center',
        margin: 0,
        padding: 0,
        border: 0,
        background: 'transparent',
        color: 'var(--dsw-alias-label-primary)',
        cursor: 'pointer',
        lineHeight: 0,
        flex: '0 0 auto',
      },
      brandMark: {
        display: 'inline-flex',
        alignItems: 'center',
        justifyContent: 'center',
        width: 13,
        height: 13,
        flex: '0 0 13px',
        color: 'var(--dsw-alias-label-primary)',
      },
      versionButton: {
        flex: '0 0 auto',
        display: 'inline-flex',
        alignItems: 'center',
        gap: 2,
        margin: 0,
        padding: 0,
        border: 'none',
        background: 'transparent',
        color: 'var(--dsw-alias-label-secondary)',
        fontSize: 8.5,
        lineHeight: 1.2,
        cursor: 'pointer',
        whiteSpace: 'nowrap',
      },
      versionDot: {
        width: 5,
        height: 5,
        borderRadius: '50%',
        background: 'var(--dsw-alias-state-error-primary)',
        display: 'inline-block',
        flex: '0 0 auto',
      },
      versionNote: {
        fontSize: 7.5,
        color: 'var(--dsw-alias-label-secondary)',
        whiteSpace: 'nowrap',
      },
      meta: {
        flex: 1,
        minWidth: 0,
        fontSize: 8.5,
        color: 'var(--dsw-alias-label-secondary)',
        whiteSpace: 'nowrap',
        overflow: 'hidden',
        textOverflow: 'ellipsis',
        textAlign: 'right',
      },
      warn: {
        fontSize: 9,
        color: 'var(--dsw-alias-state-warn-primary)',
        cursor: 'help',
        flex: '0 0 auto',
      },
      error: {
        fontSize: 9,
        color: 'var(--dsw-alias-state-error-primary)',
        whiteSpace: 'nowrap',
        overflow: 'hidden',
        textOverflow: 'ellipsis',
        minWidth: 0,
      },
      refresh: {
        flex: '0 0 auto',
        border: 'none',
        background: 'transparent',
        color: 'var(--dsw-alias-label-secondary)',
        cursor: 'pointer',
        fontSize: 13,
        lineHeight: 1,
        padding: '1px 2px',
        borderRadius: 6,
      },
      table: {
        display: 'flex',
        flexDirection: 'column',
        minWidth: 0,
      },
      legendRow: {
        display: 'grid',
        gridTemplateColumns: 'var(--ustc-key-col, 36px) repeat(3, minmax(0, 1fr))',
        columnGap: 'var(--ustc-gap, 4px)',
        alignItems: 'center',
        minWidth: 0,
        paddingBottom: 4,
        borderBottom: '1px solid var(--dsw-alias-border-l1)',
      },
      keyRow: {
        display: 'grid',
        gridTemplateColumns: 'var(--ustc-key-col, 36px) repeat(3, minmax(0, 1fr))',
        columnGap: 'var(--ustc-gap, 4px)',
        alignItems: 'center',
        minWidth: 0,
        position: 'relative',
        // Symmetric padding keeps the row content's vertical centre on the row's border-box centre,
        // which is where the absolutely positioned indicator bar (top:50%) is centred.
        paddingTop: 4,
        paddingBottom: 4,
      },
      legendCell: {
        minWidth: 0,
        display: 'flex',
        flexDirection: 'column',
        alignItems: 'center',
        gap: 0,
      },
      legendCellWide: {
        minWidth: 0,
        display: 'flex',
        flexDirection: 'row',
        alignItems: 'baseline',
        justifyContent: 'center',
        gap: 5,
      },
      legendName: {
        fontSize: 10,
        fontWeight: 700,
        color: 'var(--dsw-alias-label-primary)',
        whiteSpace: 'nowrap',
      },
      legendResetInline: {
        minWidth: 0,
        fontSize: 8,
        color: 'var(--dsw-alias-label-secondary)',
        whiteSpace: 'nowrap',
        overflow: 'hidden',
        textOverflow: 'ellipsis',
      },
      legendMeta: {
        fontSize: 8,
        lineHeight: 1.2,
        color: 'var(--dsw-alias-label-secondary)',
        whiteSpace: 'nowrap',
        textAlign: 'right',
        paddingLeft: 2,
      },
      legendReset: {
        width: '100%',
        fontSize: 8,
        color: 'var(--dsw-alias-label-secondary)',
        whiteSpace: 'nowrap',
        overflow: 'hidden',
        textOverflow: 'ellipsis',
        textAlign: 'center',
      },
      key: {
        display: 'flex',
        alignItems: 'center',
        // The label stays centred, but the toggle is taken out of the centring flow below so
        // every row's button lands on one column instead of moving with its label width.
        justifyContent: 'flex-end',
        gap: 2,
        minWidth: 0,
        position: 'relative',
        paddingLeft: 0,
        paddingRight: '2px',
        color: 'var(--dsw-alias-label-primary)',
        fontWeight: 650,
        fontSize: 10.5,
      },
      keyToggle: {
        display: 'inline-flex',
        alignItems: 'center',
        justifyContent: 'center',
        // Absolute inside the key cell: identical x on every row, whatever the label is.
        // Sits at the left of the key cell; the indicator bar is now a child of the row.
        position: 'absolute',
        left: 4,
        top: '50%',
        transform: 'translateY(-50%)',
        width: 8,
        height: 14,
        padding: 0,
        border: 'none',
        borderRadius: 4,
        background: 'transparent',
        color: 'var(--dsw-alias-label-secondary)',
        cursor: 'pointer',
        fontSize: 11,
        lineHeight: 1,
        flex: '0 0 auto',
      },
      keyLabel: {
        // Consolas first (DejaVu Sans Mono fallback on systems without it), 11px/600 for crisp 'wmw'.
        fontFamily: KEY_LABEL_FONT,
        fontSize: '11px',
        fontWeight: 600,
        letterSpacing: '0.15px',
        // The provider key names the row: they must never be clipped, even when the
        // card is squeezed to the sidebar width.
        minWidth: 'max-content',
        flex: '0 0 auto',
        overflow: 'visible',
        whiteSpace: 'nowrap',
      },
      star: {
        flex: '0 0 auto',
        fontSize: 9,
        lineHeight: 1,
        color: 'var(--dsw-alias-brand-primary)',
        cursor: 'help',
      },
      cell: {
        minWidth: 0,
        display: 'flex',
        flexDirection: 'column',
        gap: 2,
      },
      cellWide: {
        minWidth: 0,
        display: 'flex',
        flexDirection: 'row',
        alignItems: 'center',
        gap: 2,
        padding: 0,
        margin: 0,
      },
      inlineBar: {
        flex: '1 1 0',
        minWidth: 8,
        margin: 0,
        padding: 0,
        height: 5,
        position: 'relative',
        borderRadius: 999,
        background: 'transparent',
        overflow: 'hidden',
      },
      valueLine: {
        display: 'flex',
        alignItems: 'baseline',
        justifyContent: 'space-between',
        gap: 3,
        minWidth: 0,
      },
      value: {
        minWidth: 0,
        fontSize: 10.5,
        fontWeight: 650,
        color: 'var(--dsw-alias-label-primary)',
        whiteSpace: 'nowrap',
        overflow: 'hidden',
        textOverflow: 'ellipsis',
      },
      valueWide: {
        // The measured width is the preferred size; at the narrow end of the wide layout a
        // very long value (e.g. a stale "≈ 100.43/100") shrinks with an ellipsis instead of
        // pushing the inline bar below its 8px floor or overflowing into the next window.
        flex: '0 1 auto',
        minWidth: 0,
        width: 'var(--ustc-value-w, 44px)',
        textAlign: 'right',
        padding: '0 2px 0 0',
        margin: '0 0 0 -2px',
        fontSize: 10,
        fontWeight: 650,
        color: 'var(--dsw-alias-label-primary)',
        whiteSpace: 'nowrap',
        overflow: 'hidden',
        textOverflow: 'ellipsis',
      },
      percentWide: {
        flex: '0 0 auto',
        width: 24,
        textAlign: 'left',
        fontSize: 8.5,
        color: 'var(--dsw-alias-label-secondary)',
        whiteSpace: 'nowrap',
      },
      percent: {
        flex: '0 0 auto',
        fontSize: 8.5,
        color: 'var(--dsw-alias-label-secondary)',
        whiteSpace: 'nowrap',
      },
      bar: {
        position: 'relative',
        height: 6,
        borderRadius: 999,
        background: 'transparent',
        overflow: 'hidden',
      },
      track: {
        position: 'absolute',
        inset: 0,
        background: 'var(--dsw-alias-state-idle-primary)',
        opacity: 0.24,
        borderRadius: 999,
      },
      modalOverlay: {
        position: 'fixed',
        inset: 0,
        zIndex: 10000,
        background: 'rgba(0, 0, 0, 0.42)',
        display: 'flex',
        alignItems: 'center',
        justifyContent: 'center',
        padding: 16,
        boxSizing: 'border-box',
      },
      modal: {
        width: 'min(360px, 100%)',
        maxHeight: '80vh',
        overflow: 'auto',
        boxSizing: 'border-box',
        padding: 14,
        border: '1px solid var(--dsw-alias-border-l1)',
        borderRadius: 12,
        background: 'var(--dsw-alias-bg-overlay)',
        boxShadow: '0 18px 48px rgba(0, 0, 0, 0.28)',
        display: 'flex',
        flexDirection: 'column',
        gap: 9,
        color: 'var(--dsw-alias-label-primary)',
      },
      modalTitle: {
        fontSize: 13,
        fontWeight: 700,
      },
      modalVersion: {
        fontSize: 10,
        color: 'var(--dsw-alias-label-secondary)',
      },
      modalNotes: {
        maxHeight: 120,
        overflow: 'auto',
        whiteSpace: 'pre-wrap',
        fontSize: 9,
        lineHeight: 1.45,
        color: 'var(--dsw-alias-label-secondary)',
        background: 'var(--dsw-alias-bg-layer-2)',
        borderRadius: 6,
        padding: '6px 7px',
      },
      modalHint: {
        fontSize: 9,
        lineHeight: 1.4,
        color: 'var(--dsw-alias-label-secondary)',
      },
      modalRestart: {
        fontSize: 10,
        lineHeight: 1.5,
        fontWeight: 600,
        color: 'var(--dsw-alias-label-primary)',
        background: 'color-mix(in srgb, var(--dsw-alias-state-warn-primary) 12%, transparent)',
        border: '1px solid color-mix(in srgb, var(--dsw-alias-state-warn-primary) 35%, transparent)',
        borderLeft: '3px solid var(--dsw-alias-state-warn-primary)',
        borderRadius: 6,
        padding: '8px 9px',
      },
      updateWarning: {
        display: 'flex',
        alignItems: 'flex-start',
        gap: 7,
        padding: '9px 10px',
        borderRadius: 6,
        background: 'color-mix(in srgb, var(--dsw-alias-state-error-primary) 12%, transparent)',
        border: '1px solid color-mix(in srgb, var(--dsw-alias-state-error-primary) 55%, transparent)',
        borderLeft: '4px solid var(--dsw-alias-state-error-primary)',
        color: 'var(--dsw-alias-label-primary)',
      },
      updateWarningIcon: {
        flex: '0 0 auto',
        color: 'var(--dsw-alias-state-error-primary)',
        fontSize: 14,
        fontWeight: 700,
        lineHeight: 1.25,
      },
      updateWarningBody: {
        minWidth: 0,
        display: 'flex',
        flexDirection: 'column',
        gap: 2,
      },
      updateWarningTitle: {
        color: 'var(--dsw-alias-state-error-primary)',
        fontSize: 10.5,
        fontWeight: 700,
        lineHeight: 1.35,
      },
      updateWarningText: {
        fontSize: 9.5,
        fontWeight: 600,
        lineHeight: 1.5,
      },
      restartBanner: {
        display: 'block',
        marginTop: 1,
        padding: '5px 7px',
        borderRadius: 6,
        background: 'color-mix(in srgb, var(--dsw-alias-state-warn-primary) 12%, transparent)',
        borderLeft: '3px solid var(--dsw-alias-state-warn-primary)',
        color: 'var(--dsw-alias-label-primary)',
        fontSize: 9,
        lineHeight: 1.4,
        fontWeight: 600,
      },
      modalError: {
        fontSize: 9,
        lineHeight: 1.4,
        color: 'var(--dsw-alias-state-error-primary)',
      },
      modalActions: {
        display: 'flex',
        justifyContent: 'flex-end',
        gap: 6,
        marginTop: 2,
      },
      primaryButton: {
        border: 'none',
        borderRadius: 6,
        background: 'var(--dsw-alias-brand-primary)',
        color: 'var(--dsw-alias-bg-base)',
        fontSize: 10,
        fontWeight: 600,
        padding: '6px 10px',
        cursor: 'pointer',
      },
      secondaryButton: {
        border: '1px solid var(--dsw-alias-border-l1)',
        borderRadius: 6,
        background: 'transparent',
        color: 'var(--dsw-alias-label-secondary)',
        fontSize: 10,
        padding: '6px 10px',
        cursor: 'pointer',
      },
      specText: {
        fontFamily: 'monospace',
        fontSize: 8.5,
        color: 'var(--dsw-alias-label-secondary)',
        wordBreak: 'break-all',
        background: 'var(--dsw-alias-bg-layer-2)',
        padding: '5px 6px',
        borderRadius: 6,
      },
      dockHintRow: {
        display: 'flex',
        alignItems: 'flex-start',
        gap: 4,
        margin: '2px 0 0',
        width: '100%',
        minWidth: 0,
      },
      dockHint: {
        flex: '1 1 auto',
        minWidth: 0,
        border: 'none',
        background: 'transparent',
        margin: 0,
        padding: 0,
        textAlign: 'left',
        font: 'inherit',
        fontSize: 9,
        lineHeight: 1.4,
        color: 'var(--dsw-alias-label-secondary)',
        cursor: 'pointer',
        whiteSpace: 'normal',
      },
      dockHintClose: {
        flex: '0 0 auto',
        border: 'none',
        background: 'transparent',
        margin: 0,
        padding: '0 2px',
        font: 'inherit',
        fontSize: 11,
        lineHeight: 1.2,
        color: 'var(--dsw-alias-label-secondary)',
        cursor: 'pointer',
        opacity: 0.8,
      },
      dockDialogLead: {
        fontSize: 10,
        lineHeight: 1.5,
        color: 'var(--dsw-alias-label-secondary)',
        whiteSpace: 'pre-wrap',
      },
      dockDialogOk: {
        fontSize: 10,
        lineHeight: 1.45,
        color: 'var(--dsw-alias-state-success-primary)',
      },
      dockDialogError: {
        fontSize: 10,
        lineHeight: 1.45,
        color: 'var(--dsw-alias-state-error-primary)',
        wordBreak: 'break-word',
      },
      dockDialogManual: {
        fontSize: 9,
        lineHeight: 1.45,
        color: 'var(--dsw-alias-label-secondary)',
      },
      dockDialogLink: {
        marginRight: 'auto',
        fontSize: 9,
        color: 'var(--dsw-alias-brand-primary)',
        textDecoration: 'none',
      },
      hint: {
        display: 'flex',
        flexDirection: 'column',
        gap: 1,
        minWidth: 0,
      },
      hintTitle: {
        fontSize: 10,
        color: 'var(--dsw-alias-label-primary)',
      },
      hintText: {
        fontSize: 9,
        color: 'var(--dsw-alias-label-secondary)',
      },
      link: {
        flex: '0 0 auto',
        border: 'none',
        background: 'transparent',
        color: 'var(--dsw-alias-brand-primary)',
        cursor: 'pointer',
        fontSize: 9,
        padding: 0,
        whiteSpace: 'nowrap',
      },
      footerError: {
        display: 'flex',
        alignItems: 'center',
        gap: 4,
        minWidth: 0,
        fontSize: 9,
        color: 'var(--dsw-alias-state-error-primary)',
      },
      footerErrorText: {
        flex: 1,
        minWidth: 0,
        overflow: 'hidden',
        textOverflow: 'ellipsis',
        whiteSpace: 'nowrap',
      },
    };

    let fallbackT = (key) => key;

    function formatNumber(value) {
      if (typeof value !== 'number' || !Number.isFinite(value)) return '—';
      const maximumFractionDigits = value > 0 && value < 1 ? 2 : 1;
      return new Intl.NumberFormat(undefined, { maximumFractionDigits }).format(value);
    }

    function formatPercent(ratio) {
      if (typeof ratio !== 'number' || !Number.isFinite(ratio)) return null;
      const percent = ratio * 100;
      // One rule for every window: whole percentages, except below 1% where rounding
      // to zero would hide a real value. Mixing 9.4% with 13% read as a bug.
      const rounded = Math.round(percent);
      if (rounded === 0 && percent > 0) return `${(Math.round(percent * 10) / 10).toFixed(1)}%`;
      return `${rounded}%`;
    }

    function formatClock(iso) {
      const ms = typeof iso === 'string' ? Date.parse(iso) : NaN;
      if (!Number.isFinite(ms)) return '—';
      try {
        return new Intl.DateTimeFormat(undefined, {
          hour: '2-digit',
          minute: '2-digit',
          hour12: false,
        }).format(new Date(ms));
      } catch {
        return new Date(ms).toISOString().slice(11, 16);
      }
    }

    function formatUpdated(iso) {
      const ms = typeof iso === 'string' ? Date.parse(iso) : NaN;
      if (!Number.isFinite(ms)) return '—';
      try {
        return new Intl.DateTimeFormat(undefined, {
          hour: '2-digit',
          minute: '2-digit',
          second: '2-digit',
          hour12: false,
        }).format(new Date(ms));
      } catch {
        return new Date(ms).toISOString().slice(11, 19);
      }
    }

    /**
 * One shared 30s ticker for every Countdown on the card (5 keys x 3 windows + legend rows).
 * Previously each Countdown owned a setInterval and a visibilitychange listener; now there is
 * one interval and one listener while at least one countdown is mounted, and each tick
 * notifies the subscribers (React batches their state updates).
 */
const countdownListeners = new Set();
let countdownTimer = null;
let countdownVisibilityBound = false;
function countdownTick() {
  if (typeof document !== 'undefined' && document.hidden) return;
  const now = Date.now();
  for (const listener of Array.from(countdownListeners)) {
    try { listener(now); } catch { /* one bad listener must not stop the others */ }
  }
}
function subscribeCountdown(listener) {
  countdownListeners.add(listener);
  if (countdownTimer === null) {
    countdownTimer = setInterval(countdownTick, 30000);
    if (typeof document !== 'undefined' && !countdownVisibilityBound) {
      document.addEventListener('visibilitychange', countdownTick);
      countdownVisibilityBound = true;
    }
  }
  return () => {
    countdownListeners.delete(listener);
    if (countdownListeners.size === 0) {
      if (countdownTimer !== null) { clearInterval(countdownTimer); countdownTimer = null; }
      if (typeof document !== 'undefined' && countdownVisibilityBound) {
        document.removeEventListener('visibilitychange', countdownTick);
        countdownVisibilityBound = false;
      }
    }
  };
}
function Countdown(props) {
  const [now, setNow] = React.useState(() => Date.now());
  React.useEffect(() => {
    setNow(Date.now());
    return subscribeCountdown(setNow);
  }, []);
  const text = formatCountdown(props.resetAt, now);
  return h('span', { style: props.style }, text);
}

function formatCountdown(iso, now) {
      const ms = typeof iso === 'string' ? Date.parse(iso) : NaN;
      if (!Number.isFinite(ms)) return null;
      const diff = ms - now;
      if (diff <= 0) return null;
      const totalMinutes = Math.ceil(diff / 60000);
      if (totalMinutes < 60) return `${totalMinutes}m`;
      const hours = Math.floor(totalMinutes / 60);
      const minutes = totalMinutes % 60;
      if (hours < 24) return `${hours}h ${minutes}m`;
      const days = Math.floor(hours / 24);
      return `${days}d ${hours % 24}h`;
    }

    function formatFull(iso) {
      const ms = typeof iso === 'string' ? Date.parse(iso) : NaN;
      if (!Number.isFinite(ms)) return String(iso || '—');
      try {
        return new Intl.DateTimeFormat(undefined, {
          dateStyle: 'medium',
          timeStyle: 'medium',
        }).format(new Date(ms));
      } catch {
        return new Date(ms).toISOString();
      }
    }


    // The sidebar footer is global, while the key actually in use is chosen per
    // conversation. This marker lives in each pane's composer dock; the focus
    // resolver above turns it into the active session that owns the star.
    function SessionProbe(props) {
      const id = typeof props.sessionId === 'string' ? props.sessionId : null;
      const markerRef = React.useRef(null);
      React.useLayoutEffect(() => {
        const marker = markerRef.current;
        if (!marker || !id) return undefined;
        return registerSessionProbe(id, marker);
      }, [id]);
      return h('span', {
        ref: markerRef,
        'data-ustc-quota-session-probe': id || '',
        'aria-hidden': true,
        style: { display: 'none' },
      });
    }

    function useActiveSessionProvider() {
      const id = React.useSyncExternalStore(subscribeActiveSession, getActiveSession, getActiveSession);
      const [provider, setProvider] = React.useState(null);

      React.useEffect(() => {
        if (!id || clientCtx === null) {
          setProvider(null);
          return;
        }
        const sessions = clientCtx.get('sessions');
        if (!sessions || typeof sessions.binding !== 'function') {
          setProvider(null);
          return;
        }
        let binding;
        try {
          binding = sessions.binding(id);
        } catch {
          setProvider(null);
          return;
        }
        const projections = binding && binding.session ? binding.session.projections : null;
        let face;
        try {
          face = projections && typeof projections.faceOf === 'function'
            ? projections.faceOf('modelSelection')
            : null;
        } catch {
          setProvider(null);
          return;
        }
        if (!face || typeof face.getSnapshot !== 'function' || typeof face.subscribe !== 'function') {
          setProvider(null);
          return;
        }
        const read = () => {
          const value = face.getSnapshot();
          const next = value && value.next;
          setProvider(next && typeof next.provider === 'string' ? next.provider : null);
        };
        read();
        return face.subscribe(read);
      }, [id]);

      return provider;
    }

    // Resting state: the TokenWorks brand mark (five rounded tiles forming a T),
    // redrawn as a 24-viewBox monochrome line icon. Hovering the card swaps it for
    // the dock switch glyph so the header keeps a single 13 px seat.
    function TokenWorksMark(props) {
      const showSwitch = props && props.showSwitch === true;
      const targetRight = !props || props.target !== 'left';
      const tile = (x, y) => h('rect', {
        key: x + '-' + y,
        x,
        y,
        width: 5.5,
        height: 5.5,
        rx: 1.2,
        stroke: 'currentColor',
        strokeWidth: 1.6,
      });
      const frame = (children) => h('svg', {
        width: 13,
        height: 13,
        viewBox: '0 0 24 24',
        fill: 'none',
        style: { display: 'block' },
        'data-ustc-mark-glyph': showSwitch ? 'switch' : 'brand',
      }, children);
      // A layout glyph, not an arrow: a panel frame whose narrow band marks where
      // the card is about to sit. Reads as "dock to this side" at 13 px.
      const panelBand = targetRight ? 15.4 : 8.6;
      const pillX = targetRight ? 17.1 : 3.9;
      const switchGlyph = [
        h('rect', {
          key: 'frame',
          x: 2.6,
          y: 4.4,
          width: 18.8,
          height: 15.2,
          rx: 3,
          stroke: 'currentColor',
          strokeWidth: 1.5,
        }),
        h('path', {
          key: 'split',
          d: 'M' + panelBand + ' 4.4V19.6',
          stroke: 'currentColor',
          strokeWidth: 1.5,
          strokeLinecap: 'round',
        }),
        h('rect', {
          key: 'band',
          x: pillX,
          y: 9.4,
          width: 2.9,
          height: 5.2,
          rx: 1.45,
          fill: 'currentColor',
        }),
      ];
      return h('span', { style: STYLE.brandMark, 'aria-hidden': true, 'data-ustc-mark': '' },
        frame(showSwitch
          ? switchGlyph
          : [tile(2.25, 3.5), tile(9.25, 3.5), tile(16.25, 3.5), tile(9.25, 10.5), tile(9.25, 17.5)])
      );
    }


    // Automatic key selection happens on the host (agent/pre-step), which assigns the key for
    // the step about to run without touching the user's global default model. An earlier client
    // picker called session.selectModel, and the host persists that as the default — it silently
    // redirected every new conversation and could pick a provider that was not even a pool row.

    // dsh-panel-dock is an optional peer (its README "Fallback and discovery contract"). The
    // fallback must draw whenever the dock does not hold THIS card: a dock that is reloading
    // exists for a moment without any registration, and testing only the global left the card
    // rendered by neither surface. Re-read the dock on every check; older docks without has()
    // fall back to "present means holding".
    function panelDockPresent() {
      try { return typeof window !== 'undefined' && Boolean(window.__dshPanelDock); } catch { return false; }
    }
    function panelDockHolds() {
      const dock = typeof window !== 'undefined' ? window.__dshPanelDock : null;
      if (!dock) return false;
      if (typeof dock.has === 'function') {
        try { return dock.has('ustc-quota') === true; } catch { return false; }
      }
      return true;
    }
    function usePanelDockHolds() {
      const [holds, setHolds] = React.useState(panelDockHolds);
      React.useEffect(() => {
        let disposed = false;
        let subscribed = null;
        let unsubscribe = null;
        const syncSubscription = () => {
          const dock = typeof window === 'undefined' ? null : window.__dshPanelDock;
          if (dock === subscribed) return;
          if (unsubscribe) { try { unsubscribe(); } catch { /* old dock is gone */ } unsubscribe = null; }
          subscribed = dock || null;
          if (dock && typeof dock.subscribe === 'function') {
            try { unsubscribe = dock.subscribe(() => { if (!disposed) setHolds(panelDockHolds()); }); } catch { subscribed = null; }
          }
        };
        const onChange = () => { if (disposed) return; syncSubscription(); setHolds(panelDockHolds()); };
        syncSubscription();
        window.addEventListener('dsh-panel-dock-ready', onChange);
        window.addEventListener('dsh-panel-dock-gone', onChange);
        return () => {
          disposed = true;
          window.removeEventListener('dsh-panel-dock-ready', onChange);
          window.removeEventListener('dsh-panel-dock-gone', onChange);
          if (unsubscribe) { try { unsubscribe(); } catch { /* the dock may already be gone */ } }
        };
      }, []);
      return holds;
    }

    // ---- key colors (3.21.0): one hue per key; sidebar timestamps wear the hue of their key ----
    const ROW_TINT_SLOT = 'sidebar.session.row.trailing';
    // Indices 1,3,5,6,7 (the five default keys) map to green/purple/orange/teal/blue.
    // One-line layout threshold on the root's border-box width. The panel-dock B row on
    // invictus (aside 360px, frame padding 7px 6px) leaves the card 332px: a 340px threshold
    // kept that card compact while the A band (342px) was wide. 330px lets 332px go wide;
    // narrower hosts (320px and below) still get the compact two-line cells.
    const WIDE_MIN_WIDTH = 330;
    const KEY_HUES = [340, 145, 45, 275, 95, 25, 190, 222];
    /** Same key -> same hue index on every surface and across restarts (no ordering dependency). */
    function keyPaletteIndex(provider) {
      let v = 0;
      const text = String(provider || '');
      for (let i = 0; i < text.length; i += 1) v = (Math.imul(v, 9) + text.charCodeAt(i)) >>> 0;
      return v % KEY_HUES.length;
    }
    function keyHue(index) {
      const n = KEY_HUES.length;
      return KEY_HUES[(((index | 0) % n) + n) % n];
    }
    /** Indicator bar: the key's own hue as a glassy vertical gradient (static; pressure lives on the label). */
    function keyBarGradient(index) {
      const hue = keyHue(index);
      return 'linear-gradient(180deg, hsl(' + hue + ' 82% 60%) 0%, hsl(' + hue + ' 72% 42%) 100%)';
    }
    /** Pressure (0..1, platform-normalised) -> label colour: 0 default/black, 0.5 amber, 1.0 red. */
    const PRESSURE_FALLBACK_STREAMS = 4;
    function keyPressureColor(pressure) {
      const load = typeof pressure === 'number' && pressure > 0 ? Math.min(1, pressure) : 0;
      if (load <= 0) return 'var(--dsw-alias-label-primary)';
      if (load <= 0.5) {
        const amber = Math.round(load * 200);
        if (amber >= 100) return '#f59e0b';
        return 'color-mix(in srgb, #f59e0b ' + amber + '%, var(--dsw-alias-label-primary))';
      }
      const red = Math.round((load - 0.5) * 200);
      if (red >= 100) return '#dc2626';
      return 'color-mix(in srgb, #dc2626 ' + red + '%, #f59e0b)';
    }
    /**
     * Platform-aligned pressure: the worse of requests in the last 60s / rpm_limit and active
     * streams / max_parallel_requests (both read from the upstream key/info). Falls back to the
     * old in-flight/4 heuristic only when the platform limits are unavailable.
     */
    function pressureFromCounters(inflight, rpmUsed, rpmLimit, maxParallelRequests) {
      const parts = [];
      if (typeof rpmLimit === 'number' && rpmLimit > 0 && typeof rpmUsed === 'number' && Number.isFinite(rpmUsed)) parts.push(Math.max(0, rpmUsed) / rpmLimit);
      if (typeof maxParallelRequests === 'number' && maxParallelRequests > 0 && typeof inflight === 'number' && Number.isFinite(inflight)) parts.push(Math.max(0, inflight) / maxParallelRequests);
      if (parts.length > 0) return Math.max.apply(null, parts);
      return typeof inflight === 'number' && inflight > 0 ? inflight / PRESSURE_FALLBACK_STREAMS : 0;
    }
    function keyTintColor(index) {
      return 'hsl(' + keyHue(index) + ' 68% 43%)';
    }
    const sessionKeyState = { map: {}, palette: {}, listeners: new Set(), timer: null };
    async function refreshSessionKeys() {
      try {
        const url = new URL('plugins/dsh-ustc-quota/pool/sessions', document.baseURI);
        const response = await fetch(url.pathname, { cache: 'no-store' });
        if (!response || !response.ok) return;
        const body = await response.json();
        if (!body || !Array.isArray(body.sessions)) return;
        const next = {};
        for (const item of body.sessions) {
          if (!item || typeof item.id !== 'string') continue;
          const sel = item.selection;
          const provider = sel && typeof sel.provider === 'string' ? sel.provider : (typeof sel === 'string' ? sel : null);
          if (provider && provider.startsWith('ustc-')) next[item.id] = provider;
        }
        sessionKeyState.map = next;
        sessionKeyState.palette = body.palette && typeof body.palette === 'object' ? body.palette : sessionKeyState.palette;
        for (const listener of [...sessionKeyState.listeners]) { try { listener(); } catch { /* one row must not stop others */ } }
      } catch { /* keep the last map */ }
    }
    function subscribeSessionKeys(listener) {
      sessionKeyState.listeners.add(listener);
      if (sessionKeyState.timer === null) {
        void refreshSessionKeys();
        sessionKeyState.timer = setInterval(() => { void refreshSessionKeys(); }, 15000);
      }
      return () => {
        sessionKeyState.listeners.delete(listener);
        if (sessionKeyState.listeners.size === 0 && sessionKeyState.timer !== null) { clearInterval(sessionKeyState.timer); sessionKeyState.timer = null; }
      };
    }
    // Rendered by DSH in sidebar.session.row.trailing for every session row, right after the
    // relative-time span. It stays invisible; its only job is to tint that timestamp with the
    // colour of the key the conversation is currently on, and restore it on migration/unmount.
    function RowKeyTint(props) {
      const sessionId = typeof props.sessionId === 'string' ? props.sessionId : null;
      const markerRef = React.useRef(null);
      const tintRef = React.useRef(null);
      const [provider, setProvider] = React.useState(null);
      // Lightweight: only recolour the row's existing time span. No extra DOM node, no
      // per-row observer/transition — the earlier left-bar version was heavier and is replaced.
      // The host reuses the SAME span for the relative time and for compact status labels
      // (待回答/待审批/计划待审). Switching away from USTC and back flips provider null -> ustc
      // once; if the label is a status word at that moment a one-shot tint pass gives up and
      // never paints the timestamp when it returns. Painting is therefore idempotent and is
      // retried on every poll (unchanged provider included) and on row re-render, and it
      // restores the span while it holds a non-time label or has been replaced by the host.
      const restoreTint = React.useCallback(() => {
        const current = tintRef.current;
        if (!current) return;
        tintRef.current = null;
        const { time, previous, priority } = current;
        if (previous) time.style.setProperty('color', previous, priority); else time.style.removeProperty('color');
        time.removeAttribute('data-ustc-key-color');
      }, []);
      const paint = React.useCallback((nextProvider) => {
        const marker = markerRef.current;
        if (!marker) return;
        if (typeof nextProvider !== 'string') { restoreTint(); return; }
        const index = keyPaletteIndex(nextProvider);
        const row = typeof marker.closest === 'function' ? marker.closest('[data-row-key]') : null;
        if (!row) { restoreTint(); return; }
        let time = null;
        const relTime = /^(刚刚|now|\d+\s*(秒|分钟|小时|天|个月|年|s|sec|min|m|h|d|mo|y)(\s*ago)?|\d+\s*(秒|分钟|小时|天)前)$/i;
        for (const span of Array.from(row.querySelectorAll('span'))) {
          if (span === marker || span.hasAttribute('data-ustc-row-tint') || span.childElementCount !== 0) continue;
          const text = (span.textContent || '').trim();
          if (text.length > 0 && text.length <= 14 && relTime.test(text)) { time = span; break; }
        }
        if (!time) { restoreTint(); return; }
        const current = tintRef.current;
        if (current && current.time === time && current.provider === nextProvider) return;
        restoreTint();
        const previous = time.style.getPropertyValue('color');
        const priority = time.style.getPropertyPriority('color');
        time.style.setProperty('color', keyTintColor(index), 'important');
        time.setAttribute('data-ustc-key-color', nextProvider.replace(/^ustc-/, ''));
        tintRef.current = { time, previous, priority, provider: nextProvider };
      }, [restoreTint]);
      React.useEffect(() => {
        if (sessionId === null) return undefined;
        let stopped = false;
        const sync = () => {
          if (stopped) return;
          const next = sessionKeyState.map[sessionId] || null;
          // Every successful poll reaches here even when the provider is unchanged, so a row
          // whose trailing label just became a timestamp again (or whose span was replaced)
          // gets its tint back without waiting for another key switch.
          paint(next);
          setProvider(next);
        };
        sync();
        const off = subscribeSessionKeys(sync);
        return () => { stopped = true; off(); restoreTint(); };
      }, [sessionId, paint, restoreTint]);
      React.useLayoutEffect(() => {
        paint(provider);
        return restoreTint;
      }, [provider, sessionId, paint, restoreTint]);
      // Slot children may re-render without a provider change (the host flips the trailing
      // label between a timestamp and a status word); repaint after those renders too.
      React.useLayoutEffect(() => { paint(provider); });
      return h('span', { ref: markerRef, 'data-ustc-row-tint': provider || '', style: { display: 'none' } });
    }

    // ---- 3.31.0 hover cards -------------------------------------------------------------
    // Native title tooltips are OS rectangles anchored on the pointer: they cover the row being
    // inspected and the cursor sits on top of their first words. The quota card owns its hover
    // copy, so it renders a rounded card beside the whole card instead (right of a left-sidebar
    // card, left of a right-rail card), vertically aligned to the hovered target. A small delay
    // filters rows the pointer merely passes over.
    function QuotaHoverTip(props) {
      const tip = props.tip;
      const ref = React.useRef(null);
      const [placed, setPlaced] = React.useState(null);
      React.useLayoutEffect(() => {
        const el = ref.current;
        if (!el || typeof window === 'undefined') return;
        const rect = el.getBoundingClientRect();
        const vw = window.innerWidth || 1280;
        const vh = window.innerHeight || 720;
        const margin = 8;
        const gap = 10;
        const anchor = tip.anchor;
        const card = tip.card;
        let left = tip.side === 'right' ? card.right + gap : card.left - rect.width - gap;
        let top = anchor.top + anchor.height / 2 - rect.height / 2;
        if (left < margin || left + rect.width > vw - margin) {
          // No room beside the card (narrow viewport): fall back to below/above the target, never on top of it.
          left = Math.min(Math.max(anchor.left + anchor.width / 2 - rect.width / 2, margin), Math.max(margin, vw - rect.width - margin));
          top = anchor.bottom + margin;
          if (top + rect.height > vh - margin) top = anchor.top - rect.height - margin;
        }
        top = Math.min(Math.max(top, margin), Math.max(margin, vh - rect.height - margin));
        setPlaced({ left: Math.round(left), top: Math.round(top) });
      }, [tip]);
      if (!tip) return null;
      const dark = tip.theme === 'dark';
      const node = h('div', {
        ref,
        role: 'tooltip',
        className: 'ustc-hover-tip',
        'data-ustc-hover-tip': '',
        style: {
          position: 'fixed',
          left: placed ? placed.left : -9999,
          top: placed ? placed.top : -9999,
          zIndex: 2147483000,
          boxSizing: 'border-box',
          width: 'max-content',
          maxWidth: 340,
          padding: '9px 13px',
          borderRadius: 12,
          background: dark ? 'linear-gradient(180deg, #252b34 0%, #1d222a 100%)' : '#ffffff',
          color: dark ? '#eef2f7' : '#111827',
          border: dark ? '1px solid rgba(255,255,255,0.13)' : '1px solid rgba(15,23,42,0.12)',
          boxShadow: dark ? '0 12px 30px rgba(0,0,0,0.50), 0 2px 8px rgba(0,0,0,0.35)' : '0 10px 26px rgba(15,23,42,0.16), 0 2px 6px rgba(15,23,42,0.08)',
          fontFamily: tip.font || 'inherit',
          fontSize: 11.5,
          fontWeight: 500,
          lineHeight: 1.55,
          letterSpacing: '0.005em',
          textAlign: 'left',
          whiteSpace: 'pre-line',
          overflowWrap: 'anywhere',
          pointerEvents: 'none',
          userSelect: 'none',
          colorScheme: dark ? 'dark' : 'light',
        },
      }, tip.text);
      if (ReactDOM && typeof ReactDOM.createPortal === 'function' && typeof document !== 'undefined') {
        return ReactDOM.createPortal(node, document.body);
      }
      return node;
    }

    function QuotaStrip(props) {
      // Everything the card does not consume is forwarded to its root element, so
      // the dock can tag the panel (data-panel-dock-*) without a wrapper element.
      const { t: tProp, placement: placementProp, active: activeProp, visible: visibleProp, wide: wideProp, style: styleProp, ...dockProps } = props;
      const t = typeof tProp === 'function' ? tProp : fallbackT;
      const placement = placementProp === 'right' ? 'right' : 'left';
      const position = placement;
      const active = activeProp !== false;
      const [cardHovered, setCardHovered] = React.useState(false);
      // The dock may come and go (plugin toggled, HMR); this keeps the fallback predicate live.
      const dockHoldsCard = usePanelDockHolds();
      const dockPresent = panelDockPresent();
      // The hint row belongs to the native fallback and only while the dock is ABSENT — not
      // during the moment a present dock has not registered us yet. DSH only: TokenWorks has
      // no panel-dock companion, so it must not advertise one.
      // Available for the native fallback (and its dialog) while the dock is absent; the hint
      // row itself may be dismissed per plugin version (localStorage), the logo still opens the dialog.
      const dockHintAvailable = DSH_VERSION !== '' && !dockHoldsCard && !dockPresent;
      const [dockHintDismissedVersion, setDockHintDismissedVersion] = React.useState(() => {
        try { return typeof localStorage !== 'undefined' ? (localStorage.getItem(DOCK_HINT_DISMISS_KEY) || '') : '' } catch { return '' }
      });
      const showDockHint = dockHintAvailable && dockHintDismissedVersion !== CLIENT_VERSION;
      const dismissDockHint = () => {
        setDockHintDismissedVersion(CLIENT_VERSION);
        try { if (typeof localStorage !== 'undefined') localStorage.setItem(DOCK_HINT_DISMISS_KEY, CLIENT_VERSION); } catch { /* storage unavailable */ }
      };
      const [dockDialogOpen, setDockDialogOpen] = React.useState(false);
      const [dockInstalling, setDockInstalling] = React.useState(false);
      const [dockInstallError, setDockInstallError] = React.useState('');
      const [dockInstalled, setDockInstalled] = React.useState(false);
      const installPanelDock = async () => {
        if (dockInstalling || dockInstalled) return;
        setDockInstalling(true);
        setDockInstallError('');
        const controller = new AbortController();
        const timer = setTimeout(() => controller.abort(), 120000);
        try {
          const url = new URL('plugins/dsh-ustc-quota/install-panel-dock', document.baseURI);
          const response = await fetch(url.pathname, {
            method: 'POST',
            cache: 'no-store',
            headers: { 'content-type': 'application/json', accept: 'application/json' },
            body: JSON.stringify({ spec: 'dsh-panel-dock' }),
            signal: controller.signal,
          });
          const body = await response.json().catch(() => ({}));
          if (!response.ok || body.ok === false) throw new Error(body.message || body.error || ('HTTP ' + response.status));
          setDockInstalled(true);
        } catch (error) {
          setDockInstallError(error && error.message ? error.message : String(error));
        } finally {
          clearTimeout(timer);
          setDockInstalling(false);
        }
      };
      const [fontFamily, setFontFamily] = React.useState('');
      const snapshotSignatureRef = React.useRef('');
      const [narrow, setNarrow] = React.useState(false);
      // The one-line layout is used from WIDE_MIN_WIDTH (330px) up; below it keep the compact card.
      const wideLayout = placement === 'right' && !narrow;
      const [markHovered, setMarkHovered] = React.useState(false);
      const activeRef = React.useRef(active);
      React.useLayoutEffect(() => {
        const root = rootRef.current;
        if (!root) return;
        try {
          const family = getComputedStyle(root).fontFamily;
          if (family) setFontFamily(family);
        } catch { /* keep the fallback family */ }
      }, []);
      activeRef.current = active;
      // The last good snapshot survives a remount. The card re-mounts whenever the client bundle
      // is reloaded (every plugin update) and whenever the panel re-renders; starting from null
      // showed "加载中..." for as long as a cold snapshot took, which read as "the card emptied
      // itself". Painting the previous body keeps the card useful while the refresh runs.
      const [snapshot, setSnapshot] = React.useState(() => lastSnapshotBody);
      // The row whose toggle is in flight, so a double click cannot race itself.
      const [togglingProvider, setTogglingProvider] = React.useState(null);
      // Stable row order: a blocked key keeps its place instead of jumping to the bottom, which
      // happened when the host reordered its provider list.
      const rowOrder = React.useRef(new Map());

      const [poolKeys, setPoolKeys] = React.useState(null);
      // Live in-flight count per provider; polled every 2.5s so the key label darkens while
      // streams run without waiting for the quota poll.
      const [inflightNow, setInflightNow] = React.useState({});
      React.useEffect(() => {
        let stopped = false;
        let timer = 0;
        const poll = async () => {
          try {
            const url = new URL('plugins/dsh-ustc-quota/pool/inflight', document.baseURI);
            const response = await fetch(url.pathname, { cache: 'no-store' });
            if (response && response.ok) {
              const body = await response.json();
              if (!stopped && body && body.keys && typeof body.keys === 'object') {
                const next = body.keys;
                setInflightNow((prev) => JSON.stringify(prev) === JSON.stringify(next) ? prev : next);
              }
            }
          } catch { /* keep the last reading */ }
          if (!stopped) timer = setTimeout(poll, 4000);
        };
        void poll();
        return () => { stopped = true; if (timer) clearTimeout(timer); };
      }, []);
      const [error, setError] = React.useState(null);
      const [loading, setLoading] = React.useState(() => lastSnapshotBody === null);
      const [refreshing, setRefreshing] = React.useState(false);
      const requestSeq = React.useRef(0);
      const cancelledRef = React.useRef(false);
      const rootRef = React.useRef(null);
      // 3.31.0 custom hover card state. Anchors/card rects are measured once on enter; the portal
      // component measures itself and chooses a side, so the hovered row and the pointer stay clear.
      const [hoverTip, setHoverTip] = React.useState(null);
      const hoverTipTimer = React.useRef(0);
      const hoverTipSeq = React.useRef(0);
      const cancelHoverTip = React.useCallback(() => {
        if (hoverTipTimer.current) { clearTimeout(hoverTipTimer.current); hoverTipTimer.current = 0; }
      }, []);
      const hideHoverTip = React.useCallback(() => {
        cancelHoverTip();
        setHoverTip(null);
      }, [cancelHoverTip]);
      const scheduleHoverTip = React.useCallback((event, text, delay) => {
        if (!text) return;
        const anchorEl = event && event.currentTarget;
        const cardEl = rootRef.current;
        if (!anchorEl || !cardEl) return;
        cancelHoverTip();
        const card = cardEl.getBoundingClientRect();
        const anchorRect = anchorEl.getBoundingClientRect();
        const vw = (typeof window !== 'undefined' && window.innerWidth) || 1280;
        let theme = 'dark';
        try {
          const color = (typeof getComputedStyle === 'function' ? getComputedStyle(cardEl).color : '') || '';
          const rgb = color.match(/rgba?\((\d+),\s*(\d+),\s*(\d+)/);
          if (rgb) theme = (Number(rgb[1]) + Number(rgb[2]) + Number(rgb[3])) / 3 > 128 ? 'dark' : 'light';
        } catch { /* keep dark */ }
        const side = card.left + card.width / 2 < vw / 2 ? 'right' : 'left';
        const id = ++hoverTipSeq.current;
        const tip = {
          id,
          text: String(text),
          anchor: { left: anchorRect.left, top: anchorRect.top, width: anchorRect.width, height: anchorRect.height, right: anchorRect.right, bottom: anchorRect.bottom },
          card: { left: card.left, top: card.top, width: card.width, height: card.height, right: card.right, bottom: card.bottom },
          side,
          theme,
          font: fontFamily || '',
        };
        hoverTipTimer.current = setTimeout(() => { hoverTipTimer.current = 0; setHoverTip(tip); }, delay === undefined ? 140 : delay);
      }, [cancelHoverTip, fontFamily]);
      const hoverTipHandlers = React.useCallback((text, delay) => ({
        onMouseEnter: (event) => { scheduleHoverTip(event, text, delay); },
        onMouseLeave: () => { hideHoverTip(); },
        onFocus: (event) => { scheduleHoverTip(event, text, 0); },
        onBlur: () => { hideHoverTip(); },
      }), [scheduleHoverTip, hideHoverTip]);
      React.useEffect(() => () => cancelHoverTip(), [cancelHoverTip]);
      React.useEffect(() => {
        if (!hoverTip) return undefined;
        const clear = () => setHoverTip(null);
        window.addEventListener('scroll', clear, true);
        window.addEventListener('resize', clear);
        window.addEventListener('blur', clear);
        return () => {
          window.removeEventListener('scroll', clear, true);
          window.removeEventListener('resize', clear);
          window.removeEventListener('blur', clear);
        };
      }, [hoverTip]);
      const activeProvider = useActiveSessionProvider();
      const [updateInfo, setUpdateInfo] = React.useState(null);
      const [updateOpen, setUpdateOpen] = React.useState(false);
      const [updateChecking, setUpdateChecking] = React.useState(false);
      const [updateApplying, setUpdateApplying] = React.useState(false);
      const [updateRestartPending, setUpdateRestartPending] = React.useState(false);
      const [restartNotice, setRestartNotice] = React.useState(false);
      const [updateNotice, setUpdateNotice] = React.useState('');
      const [updateError, setUpdateError] = React.useState('');
      const [updateResult, setUpdateResult] = React.useState('');
      const updateCheckingRef = React.useRef(false);
      const noticeTimerRef = React.useRef(null);

      const showUpdateNotice = React.useCallback((text) => {
        if (noticeTimerRef.current) clearTimeout(noticeTimerRef.current);
        setUpdateNotice(text);
        noticeTimerRef.current = setTimeout(() => {
          noticeTimerRef.current = null;
          setUpdateNotice('');
        }, 4000);
      }, []);

      React.useEffect(() => () => {
        if (noticeTimerRef.current) clearTimeout(noticeTimerRef.current);
      }, []);

      // Best effort: a missing or older pool plugin must not disturb the quota card.
      const loadPool = React.useCallback(async () => {
        // The standalone pool plugin is retired (POOL_ENDPOINT === ''). Previously this still
        // called fetch('') on every snapshot poll, re-downloading the app page and failing JSON.parse.
        if (!POOL_ENDPOINT) return;
        try {
          const response = await fetch(POOL_ENDPOINT, { cache: 'no-store', headers: { accept: 'application/json' } });
          if (!response.ok) { setPoolKeys(null); return; }
          const body = await response.json();
          if (body && Array.isArray(body.keys)) setPoolKeys(body.keys);
          else setPoolKeys(null);
        } catch {
          // Pool gone or unreachable: drop the colour instead of freezing the last value.
          setPoolKeys(null);
        }
      }, []);

      const pressureForProvider = React.useCallback((provider) => {
        if (!Array.isArray(poolKeys) || typeof provider !== 'string') return null;
        const id = provider.replace(/^ustc-/, '');
        return poolKeys.find((entry) => entry && entry.id === id) ?? null;
      }, [poolKeys]);

      const load = React.useCallback(async (force) => {
        const seq = ++requestSeq.current;
        if (force) setRefreshing(true);
        try {
          const url = new URL(ENDPOINT, document.baseURI);
          const language = typeof navigator !== 'undefined'
            && String(navigator.language || '').toLowerCase().startsWith('en') ? 'en' : 'zh';
          url.searchParams.set('lang', language);
          if (force) url.searchParams.set('force', '1');
          const response = await fetch(url.pathname + url.search, {
            cache: 'no-store',
            headers: { accept: 'application/json' },
          });
          if (!response.ok) throw new Error(`HTTP ${response.status}`);
          const body = await response.json();
          if (!body || !Array.isArray(body.keys)) throw new Error('invalid snapshot');
          if (seq !== requestSeq.current || cancelledRef.current) return null;
          reloadForHostVersion(body.pluginVersion);
          setRestartNotice(needsRestartForStaleClient(body));
          // Polling returns the same snapshot most of the time; re-rendering the strip
          // for identical data only costs layout work.
          const signature = JSON.stringify(body);
          if (snapshotSignatureRef.current !== signature) {
            snapshotSignatureRef.current = signature;
            lastSnapshotBody = body;
          setSnapshot(body);
          }
          setError(null);
          setLoading(false);
          return body;
        } catch (err) {
          if (seq !== requestSeq.current || cancelledRef.current) return null;
          setError(err && err.message ? err.message : 'request failed');
          setLoading(false);
          return null;
        } finally {
          if (force && !cancelledRef.current) setRefreshing(false);
        }
      }, []);

      const checkForUpdate = React.useCallback(async (manual) => {
        if (updateCheckingRef.current) return null;
        updateCheckingRef.current = true;
        setUpdateChecking(true);
        if (manual) showUpdateNotice(t('updateChecking'));
        try {
          let info = null;
          try {
            const url = new URL(UPDATE_ENDPOINT, document.baseURI);
            if (manual) url.searchParams.set('force', '1');
            const response = await fetch(url.pathname + url.search, {
              cache: 'no-store',
              headers: { accept: 'application/json' },
            });
            if (response.ok) {
              const body = await response.json();
              if (body && body.ok !== false) info = normalizeUpdateInfo(body);
            }
          } catch {
            info = null;
          }
          if (!info) {
            if (manual) showUpdateNotice(t('updateFailed'));
            return null;
          }
          const available = isNewerVersion(info.latestVersion, CLIENT_VERSION);
          const next = {
            ...info,
            updateAvailable: available,
            canApply: available && info.canApply === true,
          };
          setUpdateInfo(next);
          if (manual) showUpdateNotice(available ? t('updateAvailable') : t('updateUpToDate'));
          return next;
        } catch {
          if (manual) showUpdateNotice(t('updateFailed'));
          return null;
        } finally {
          updateCheckingRef.current = false;
          setUpdateChecking(false);
        }
      }, [showUpdateNotice, t]);

      React.useEffect(() => {
        const boot = setTimeout(() => { void checkForUpdate(false); }, 1200);
        const daily = setInterval(() => { void checkForUpdate(false); }, UPDATE_INTERVAL_MS);
        return () => {
          clearTimeout(boot);
          clearInterval(daily);
        };
      }, [checkForUpdate]);

      React.useEffect(() => {
        if (!updateOpen) return undefined;
        const onKeyDown = (event) => {
          if (event.key === 'Escape' && !updateApplying) setUpdateOpen(false);
        };
        window.addEventListener('keydown', onKeyDown);
        return () => window.removeEventListener('keydown', onKeyDown);
      }, [updateOpen, updateApplying]);

      React.useEffect(() => {
        cancelledRef.current = false;
        let disposed = false;
        let timer = null;
        let failures = 0;

        function schedule(ms) {
          if (disposed) return;
          const delay = Number.isFinite(ms) ? Math.max(5000, ms) : 15000;
          timer = setTimeout(run, delay);
        }

        async function run() {
          // A hidden window still pays for setState: skip the request and the render.
          if (typeof document !== 'undefined' && document.hidden) {
            schedule(15000);
            return;
          }
          if (!activeRef.current) {
            // The card is mounted in the other seat right now: keep the last data,
            // skip the request, and try again on the next tick.
            schedule(15000);
            return;
          }
          const body = await load(false);
          if (disposed) return;
          void loadPool();
          if (body) {
            failures = 0;
            schedule(Number.isFinite(body.pollAfterMs) ? body.pollAfterMs : 15000);
          } else {
            failures = Math.min(failures + 1, 4);
            schedule(Math.min(60000, 5000 * Math.pow(2, failures)));
          }
        }

        async function boot() {
          const body = await load(true);
          if (disposed) return;
          void loadPool();
          schedule(body && Number.isFinite(body.pollAfterMs) ? body.pollAfterMs : 15000);
        }

        boot();

        const onVisibility = () => {
          if (document.hidden) return;
          if (timer) {
            clearTimeout(timer);
            timer = null;
          }
          run();
        };
        document.addEventListener('visibilitychange', onVisibility);

        return () => {
          disposed = true;
          cancelledRef.current = true;
          if (timer) clearTimeout(timer);
          document.removeEventListener('visibilitychange', onVisibility);
        };
      }, [load]);

      React.useLayoutEffect(() => {
        const root = rootRef.current;
        if (!root || typeof ResizeObserver !== 'function') return undefined;
        const observer = new ResizeObserver(() => {
          // Border-box width: the padding-free content box is always smaller and would
          // misfire the threshold by the card's own insets.
          const width = root.getBoundingClientRect().width;
          setNarrow(width < WIDE_MIN_WIDTH);
        });
        observer.observe(root);
        return () => { observer.disconnect(); };
      }, [wideProp]);


      const toggleKey = React.useCallback(async (providerId, enableNext) => {
        const id = String(providerId || '').replace(/^ustc-/, '');
        if (id === '') return;
        // Paint the new state before the request: a full snapshot re-polls every key and took
        // over ten seconds, which made a click feel broken.
        const paint = (enabledState) => {
          setSnapshot((current) => {
            if (!current || !Array.isArray(current.keys)) return current;
            return {
              ...current,
              keys: current.keys.map((key) => {
                if (key.provider !== providerId) return key;
                return enabledState
                  ? { ...key, enabled: true }
                  // A blocked key is not polled, so its numbers are no longer live.
                  : {
                    ...key,
                    enabled: false,
                    windows: (Array.isArray(key.windows) ? key.windows : []).map((window) => ({
                      ...window, state: 'not-configured', used: null, limit: null, ratio: null, resetAt: null,
                    })),
                  };
              }),
            };
          });
        };
        paint(enableNext);
        setTogglingProvider(providerId);
        try {
          const url = new URL('plugins/dsh-ustc-quota/key/enable', document.baseURI);
          const response = await fetch(url.pathname + url.search, {
            method: 'POST',
            headers: { 'content-type': 'application/json', accept: 'application/json' },
            body: JSON.stringify({ id, enabled: enableNext }),
          });
          if (!response.ok) throw new Error('HTTP ' + response.status);
          // Reconcile without forcing: the other keys keep their cached numbers.
          void load(false);
        } catch {
          // The write failed, so the local flip was a lie: repaint the truth.
          paint(!enableNext);
          void load(true);
        } finally {
          setTogglingProvider(null);
        }
      }, [load]);

      const rawKeys = snapshot && Array.isArray(snapshot.keys) ? snapshot.keys : [];
      // Assign a slot to every provider the first time it appears; never reassign it.
      for (const entry of rawKeys) {
        if (entry && typeof entry.provider === 'string' && !rowOrder.current.has(entry.provider)) {
          rowOrder.current.set(entry.provider, rowOrder.current.size);
        }
      }
      const keys = rawKeys.slice().sort((a, b) => {
        const ra = rowOrder.current.has(a.provider) ? rowOrder.current.get(a.provider) : Number.MAX_SAFE_INTEGER;
        const rb = rowOrder.current.has(b.provider) ? rowOrder.current.get(b.provider) : Number.MAX_SAFE_INTEGER;
        return ra - rb;
      });
      const warnings = snapshot && Array.isArray(snapshot.warnings) ? snapshot.warnings : [];
      const defaultProvider = snapshot && typeof snapshot.defaultProvider === 'string' ? snapshot.defaultProvider : null;
      const updated = snapshot && snapshot.generatedAt ? formatUpdated(snapshot.generatedAt) : null;
      const tokenworksNotReady = warnings.includes('tokenworks-not-ready');

      if (wideProp === false) return null;
      // Hidden seat: keep the component (and its data) mounted, render no DOM.
      if (visibleProp === false) return null;

      function handleVersionClick() {
        if (updateInfo && updateInfo.updateAvailable) {
          setUpdateError('');
          setUpdateResult('');
          setUpdateOpen(true);
          return;
        }
        void checkForUpdate(true);
      }

      async function copyUpdateSpec() {
        if (!updateInfo || !updateInfo.spec) return;
        try {
          await navigator.clipboard.writeText(updateInfo.spec);
          setUpdateResult(t('updateCopied'));
        } catch {
          setUpdateError(t('updateNoProvider'));
        }
      }

      async function postUpdateApply(info) {
        const response = await fetch(UPDATE_APPLY_ENDPOINT, {
          method: 'POST',
          cache: 'no-store',
          headers: {
            accept: 'application/json',
            // The route enforces the same JSON gate as every other write, so the request has to
            // declare a JSON body even though the token carries the intent.
            'content-type': 'application/json',
            'x-dsh-update-token': info.applyToken,
          },
          body: '{}',
        });
        const body = await response.json().catch(() => null);
        return { response, body };
      }

      async function applyUpdate() {
        if (!updateInfo || updateApplying) return;
        if (!updateInfo.applyToken) {
          setUpdateError(t('updateNoProvider'));
          return;
        }
        setUpdateApplying(true);
        setUpdateRestartPending(false);
        setUpdateError('');
        setUpdateResult('');
        try {
          let target = updateInfo;
          let attempt = await postUpdateApply(target);
          if (attempt.response.status === 403 && attempt.body && attempt.body.error === 'invalid-update-token') {
            const fresh = await checkForUpdate(true);
            if (fresh && fresh.updateAvailable && fresh.applyToken) {
              target = fresh;
              setUpdateInfo(fresh);
              attempt = await postUpdateApply(fresh);
            }
          }
          const { response, body } = attempt;
          if (!response.ok || !body || body.ok !== true) {
            setUpdateApplying(false);
            setUpdateError(`${t('updateFailed')}${body && body.error ? `: ${body.error}` : ''}`);
            void checkForUpdate(true);
            return;
          }
          const result = body.result;
          if (result && (result.application === 'failed' || result.error)) {
            setUpdateApplying(false);
            setUpdateError(t('updateFailed'));
            void checkForUpdate(true);
            return;
          }
          const hotReload = DSH_HOT_UPDATE && !(result && result.application === 'restart-required');
          if (result && result.changed === false) {
            setUpdateApplying(false);
            if (hotReload) {
              setUpdateResult(t('updateHotReload'));
              return;
            }
            // A no-op from an older manager usually means the package is
            // already on disk but the running Host is still the old version.
            holdHostReload = true;
            setUpdateRestartPending(true);
            setUpdateResult(t('updateRestartPrompt'));
            return;
          }
          setUpdateApplying(false);
          if (result && result.application === 'restart-required') {
            holdHostReload = true;
            setUpdateRestartPending(true);
            setUpdateResult(t('updateRestartPrompt'));
            return;
          }
          if (DSH_HOT_UPDATE) {
            setUpdateResult(t('updateHotReload'));
            return;
          }
          holdHostReload = true;
          setUpdateRestartPending(true);
          setUpdateResult(t('updateRestartPrompt'));
        } catch (err) {
          setUpdateApplying(false);
          const detail = err && err.message ? `: ${err.message}` : '';
          setUpdateError(`${t('updateFailed')}${detail}`);
          void checkForUpdate(true);
        }
      }

      function errorText(code, detail) {
        if (code === 'tokenworks-error' && typeof detail === 'string' && detail.trim() !== '') {
          return detail.trim();
        }
        const key = `error.${typeof code === 'string' && code ? code : 'unknown'}`;
        const translated = t(key);
        if (translated !== key) return translated;
        const fallback = t('error.unknown');
        return fallback !== 'error.unknown' ? fallback : t('unavailable');
      }

      function estimatedTextWidth(value) {
        let width = 0;
        for (const character of String(value || '')) {
          width += /[\u3400-\u9fff]/.test(character) ? 10.5 : 6.3;
        }
        return width;
      }

      function keyDisplayLabel(key) {
        const label = typeof key.label === 'string' && key.label ? key.label : key.provider;
        return key.provider === 'ustc-llm' && label === 'TokenWorks' ? t('tokenworksRow') : label;
      }

      function keyIsCurrent(key, currentProvider, fallbackProvider) {
        return typeof currentProvider === 'string'
          ? key.provider === currentProvider
          : key.default || key.provider === fallbackProvider;
      }

      function keyColumnWidthFor(rows, currentProvider, fallbackProvider) {
        let width = 36;
        for (const key of Array.isArray(rows) ? rows : []) {
          const displayLabel = keyDisplayLabel(key);
          const isCurrent = keyIsCurrent(key, currentProvider, fallbackProvider);
          width = Math.max(
            width,
            estimatedTextWidth(displayLabel)
              + (isCurrent ? 7 : 0)
              + 8,
          );
        }
        return Math.ceil(width);
      }

      function sourceLabel(source) {
        if (source === 'user') return t('sourceUser');
        if (source === 'cache') return t('sourceCache');
        if (source === 'derived') return t('sourceDerived');
        return t('sourceKey');
      }

      function windowLegend(id) {
        const label = t(`window${id}`);
        const candidates = keys
          .map((key) => (Array.isArray(key.windows) ? key.windows.find((window) => window.id === id) : null))
          .filter(Boolean);
        const primary = candidates.find((window) => window.state === 'active' || window.state === 'stale')
          || candidates[0]
          || null;
        let resetText = '—';
        if (primary) {
          if (primary.state === 'resetting') {
            resetText = t('resetting');
          } else if (primary.resetAt) {
            resetText = formatClock(primary.resetAt);
          }
        }
        // 3.31.0: identical reset instants (the default: every key shares a window) are stated once.
        const uniqueResetLines = [...new Set(candidates.map((window) => `${window.id}: ${window.resetAt ? formatFull(window.resetAt) : t('notConfigured')}`))];
        const title = candidates.length > 0
          ? [`${t('nextReset')}: ${resetText}`, ...uniqueResetLines].join('\n')
          : label;
        return h('div', Object.assign({
          style: wideLayout ? STYLE.legendCellWide : STYLE.legendCell,
          'aria-label': title,
        }, hoverTipHandlers(title, 120)),
          h('div', { style: STYLE.legendName }, label),
          h('div', { style: wideLayout ? STYLE.legendResetInline : STYLE.legendReset },
            resetText,
            primary && primary.state !== 'resetting' && primary.resetAt
              ? h('span', null, ' · ', h(Countdown, { resetAt: primary.resetAt }))
              : null
          )
        );
      }

      function cell(window) {
        const label = t(`window${window.id}`);

        if (window.state === 'not-configured') {
          return h('div', Object.assign({ style: STYLE.cell, 'aria-label': label + ': ' + t('notConfigured') }, hoverTipHandlers(label + ': ' + t('notConfigured'), 260)),
            h('div', { style: { ...STYLE.value, color: 'var(--dsw-alias-label-secondary)' } }, '—')
          );
        }

        if (window.state === 'resetting') {
          return h('div', Object.assign({ style: STYLE.cell, 'aria-label': label + ': ' + t('resetting') }, hoverTipHandlers(label + ': ' + t('resetting'), 260)),
            h('div', { style: { ...STYLE.value, color: 'var(--dsw-alias-label-secondary)' } }, t('resetting')),
            h('div', { style: STYLE.bar, role: 'progressbar', 'aria-label': label, 'aria-valuetext': t('resetting') },
              h('div', { style: STYLE.track, 'aria-hidden': true })
            )
          );
        }

        const ratio = typeof window.ratio === 'number' && Number.isFinite(window.ratio) ? window.ratio : null;
        const percent = formatPercent(ratio);
        const usedColor = ratio !== null && ratio >= 0.9
          ? 'var(--dsw-alias-state-error-primary)'
          : ratio !== null && ratio >= 0.7
            ? 'var(--dsw-alias-state-warn-primary)'
            : 'var(--dsw-alias-state-success-primary)';
        const percentColor = ratio !== null && ratio >= 0.9
          ? 'var(--dsw-alias-state-error-primary)'
          : ratio !== null && ratio >= 0.7
            ? 'var(--dsw-alias-state-warn-primary)'
            : 'var(--dsw-alias-label-secondary)';
        const used = typeof window.used === 'number' && Number.isFinite(window.used) ? window.used : null;
        const limit = typeof window.limit === 'number' && Number.isFinite(window.limit) ? window.limit : null;
        const remaining = used !== null && limit !== null ? Math.max(0, limit - used) : null;
        const valueText = used === null
          ? (limit === null ? t('unknownUsage') : `—/${formatNumber(limit)}`)
          : `${formatNumber(used)}/${limit === null ? '—' : formatNumber(limit)}`;
        const isStale = window.state === 'stale';
        const fill = ratio === null || ratio <= 0 ? 0 : Math.min(1, Math.max(0, ratio));
        // transform keeps the change on the compositor; a sub-3% sliver keeps the pixel
        // floor via width so it stays visible.
        const sliver = fill > 0 && fill < 0.03;
        const fillStyle = sliver
          ? { width: '6px' }
          : { width: '100%', transform: `scaleX(${fill})`, transformOrigin: 'left center' };
        const titleParts = [label, valueText];
        if (percent) titleParts.push(percent);
        if (remaining !== null) titleParts.push(`${t('remaining')} ${formatNumber(remaining)}`);
        if (window.resetAt) {
          const clock = formatClock(window.resetAt);
          const countdown = formatCountdown(window.resetAt, Date.now());
          titleParts.push(`${t('resetAt')} ${clock}${countdown ? ` (${countdown})` : ''}`);
        }
        // 3.31.0: hover cards describe quota only; internal derivation labels are not shown.
        if (isStale) titleParts.push(t('stale'));

        const barNode = (style) => h('div', {
          style: { ...style, opacity: isStale ? 0.55 : 1 },
          role: 'progressbar',
          'aria-label': label,
          'aria-valuemin': 0,
          'aria-valuemax': 100,
          'aria-valuenow': ratio === null ? undefined : Math.round(Math.min(1, Math.max(0, ratio)) * 100),
          'aria-valuetext': percent || valueText,
        },
        h('div', { style: STYLE.track, 'aria-hidden': true }),
        h('div', {
          style: {
            position: 'relative',
            height: '100%',
            ...fillStyle,
            background: usedColor,
            borderRadius: 999,
            transition: sliver ? 'none' : 'transform 200ms ease',
            willChange: sliver ? 'auto' : 'transform',
          },
        })
        );
        const valueNode = (style) => h('span', { style: style }, `${isStale ? '≈ ' : ''}${valueText}`);
        const percentNode = (style) => (percent ? h('span', { style: { ...style, color: percentColor } }, percent) : null);

        const cellTitle = titleParts.join(' · ');
        if (wideLayout) {
          const cellValueWidth = valueWidths.get(window.id);
          const valueStyle = cellValueWidth ? { ...STYLE.valueWide, width: `${cellValueWidth}px` } : STYLE.valueWide;
          return h('div', Object.assign({ style: STYLE.cellWide, 'aria-label': cellTitle }, hoverTipHandlers(cellTitle, 260)),
            valueNode(valueStyle),
            barNode(STYLE.inlineBar),
            percentNode(STYLE.percentWide)
          );
        }

        return h('div', Object.assign({ style: STYLE.cell, 'aria-label': cellTitle }, hoverTipHandlers(cellTitle, 120)),
          h('div', { style: STYLE.valueLine },
            valueNode(STYLE.value),
            percentNode(STYLE.percent)
          ),
          barNode(STYLE.bar)
        );
      }

      function keyRow(key, index, currentProvider, pressureOf) {
        const blocked = key.enabled === false;
        const windows = Array.isArray(key.windows) ? key.windows : [];
        const byId = new Map(windows.map((window) => [window.id, window]));
        const limited = key.blocked === true || windows.some((window) =>
          (window.state === 'active' || window.state === 'stale')
          && typeof window.ratio === 'number'
          && window.ratio >= 1);
        const label = typeof key.label === 'string' && key.label ? key.label : key.provider;
        const displayLabel = key.provider === 'ustc-llm' && label === 'TokenWorks' ? t('tokenworksRow') : label;
        const keyError = key.ok === false ? errorText(key.error, key.errorDetail) : null;
        // "Unavailable" = cannot serve right now: switched off, rate-limited/422-held, failing its
        // quota probe, or over a budget. Such a key's label turns red and the hover title says why.
        // Unknown quota (no parsable window) is NOT unavailable: the key still serves; it is only a
        // hover note. The per-key "!" badge was retired in 3.26.1.
        const unavailable = blocked === true || key.rateLimited === true || keyError !== null || limited === true;
        const issue = blocked === true
          ? t('keyBlocked')
          : (limited === true
            ? t('limited')
            : (key.rateLimited === true ? t('rateLimited') : keyError));
        const quotaNote = key.quotaKnown === false ? t('quotaUnknown') : null;
        const poolState = typeof pressureOf === 'function' ? pressureOf(key.provider) : null;
        const pressureColor = poolPressureColor(poolState);
        const pressureTitle = poolPressureTitle(poolState, t);
        const live = inflightNow && typeof inflightNow === 'object' ? inflightNow[key.provider] : null;
        const inflightCount = live && typeof live.inflight === 'number' ? live.inflight : (typeof key.inflight === 'number' ? key.inflight : 0);
        const rpmUsed = live && typeof live.rpmUsed === 'number' ? live.rpmUsed : (typeof key.rpmUsed === 'number' ? key.rpmUsed : null);
        const rpmLimit = typeof key.rpmLimit === 'number' && key.rpmLimit > 0 ? key.rpmLimit : null;
        const maxParallel = typeof key.maxParallelRequests === 'number' && key.maxParallelRequests > 0 ? key.maxParallelRequests : null;
        const pressure = pressureFromCounters(inflightCount, rpmUsed, rpmLimit, maxParallel);
        const keyBar = keyBarGradient(keyPaletteIndex(key.provider));
        // Unavailable -> red label (reason in hover title); healthy -> platform-aligned pressure colour.
        const keyColor = unavailable ? '#dc2626' : keyPressureColor(pressure);
        const keyHueNow = keyHue(keyPaletteIndex(key.provider));
        // Hover: the platform's own two counters, not just a concurrency count.
        const inflightTitle = t('rpmWindowLabel') + ' ' + (typeof rpmUsed === 'number' ? rpmUsed : '—') + '/' + (rpmLimit !== null ? rpmLimit : '—')
          + ' · ' + t('inflightLabel') + ' ' + inflightCount + '/' + (maxParallel !== null ? maxParallel : '—');
        const isCurrent = typeof currentProvider === 'string'
          ? key.provider === currentProvider
          : key.default || key.provider === defaultProvider;
        const keyTitle = [...[key.provider, label, keyError, issue].filter(Boolean), quotaNote, inflightTitle, unavailable ? null : pressureTitle].filter(Boolean).join(' · ');
        const indicatorTitle = isCurrent ? (typeof currentProvider === 'string' ? `${t('currentKey')} · ${currentProvider}` : t('default')) : null;

        // React state would need every caller to thread a hover flag through; a CSS class keeps
        // the behaviour attached to the markup itself.
        return h('div', {
          key: key.provider,
          className: blocked ? 'ustc-key-row ustc-key-blocked' : 'ustc-key-row',
          style: {
            ...STYLE.keyRow,
            // A blocked key stays readable but visibly out of service.
            ...(blocked ? { opacity: 0.45 } : {}),
          },
        },
        h('span', Object.assign({
          'data-ustc-key-indicator': isCurrent ? 'current' : 'idle',
          'aria-hidden': 'true',
          style: {
            position: 'absolute',
            // Percentage of the row (~ the card content width): -1.6% is about -4px on the
            // 244px card, the same visual inset as before, and scales with the card width
            // instead of hard-coding a pixel offset tied to the host surface padding.
            left: '-1.6%',
            top: '50%',
            transform: 'translateY(-50%)',
            width: '4px',
            height: isCurrent ? '16px' : '8px',
            borderRadius: '2px',
            background: keyBar,
            transition: 'height 150ms ease, background 150ms linear',
            ...(isCurrent ? { boxShadow: '0 0 5px hsla(' + keyHueNow + ' 80% 55% / 0.30)' } : {}),
          },
        }, indicatorTitle ? hoverTipHandlers(indicatorTitle, 120) : {})),
        h('div', Object.assign({ style: STYLE.key, 'aria-label': keyTitle }, hoverTipHandlers(keyTitle, 140)),
        h('button', {
          type: 'button',
          className: 'ustc-key-toggle',
          'aria-label': blocked ? t('unblockKey') : t('blockKey'),
          disabled: togglingProvider === key.provider,
          // Pass the state we want next: blocked -> unblock.
        onClick: () => { void toggleKey(key.provider, blocked) },
          style: STYLE.keyToggle,
        }, blocked ? '⊘' : '○'),
        h('span', {
          // Pressure moves from the bar to the label: black/theme text -> amber -> red.
          style: { ...STYLE.keyLabel, color: keyColor, transition: 'color 150ms linear' },
        }, displayLabel),

        ),
        WINDOW_IDS.map((id) => cell(byId.get(id) || {
          id,
          state: 'not-configured',
          source: null,
          used: null,
          limit: null,
          ratio: null,
          resetAt: null,
        }))
        );
      }

      const failed = keys.filter((key) => key.ok === false);
      // The key column is measured, not guessed: a short estimate would clip the row
      // name, and the name is the only thing that identifies the row.
      const estimatedKeyWidth = keyColumnWidthFor(keys, activeProvider, defaultProvider);
      // Align the bars by sizing the value column to the longest value on screen.
      let valueChars = 3;
      for (const key of keys) {
        for (const window of (key.windows || [])) {
          const usedValue = typeof window.used === 'number' && Number.isFinite(window.used) ? window.used : null;
          const limitValue = typeof window.limit === 'number' && Number.isFinite(window.limit) ? window.limit : null;
          const text = usedValue === null
            ? '—'
            : `${formatNumber(usedValue)}/${limitValue === null ? '—' : formatNumber(limitValue)}`;
          if (text.length > valueChars) valueChars = text.length;
        }
      }
      // Width per window column: each column only needs to fit its own widest value,
      // so 3h/12h do not inherit the 24h column's wider numbers.
      // Column widths are measured with Canvas text metrics (no DOM probe, no forced
      // layout). Cached per [keys, fontFamily]: polling, hover and update-check state
      // changes reuse the previous measurement.
      const valueWidths = React.useMemo(() => {
        const widths = new Map();
        for (const windowId of WINDOW_IDS) {
          let widest = 0;
          for (const key of keys) {
            const window = (key.windows || []).find((item) => item.id === windowId);
            if (!window) continue;
            const usedValue = typeof window.used === 'number' && Number.isFinite(window.used) ? window.used : null;
            const limitValue = typeof window.limit === 'number' && Number.isFinite(window.limit) ? window.limit : null;
            const text = usedValue === null
              ? '—'
              : `${formatNumber(usedValue)}/${limitValue === null ? '—' : formatNumber(limitValue)}`;
            const label = window.state === 'stale' ? `≈ ${text}` : text;
            widest = Math.max(widest, measureTextPx(label, 10, 650, fontFamily));
          }
          if (widest > 0) widths.set(windowId, Math.ceil(widest + 1));
        }
        return widths;
      }, [keys, fontFamily]);
      const measuredKeyWidth = React.useMemo(() => {
        let widest = 0;
        for (const key of keys) {
          widest = Math.max(widest, measureTextPx(keyDisplayLabel(key), 11, 600, KEY_LABEL_FONT));
        }
        return widest > 0 ? Math.ceil(widest + 1) : 0;
      }, [keys]);
      // Stale windows render an '≈ ' prefix, so the value column needs those chars too.
      // No star and no exclamation badge take part in the key column width any more.
      const keyColumnWidth = measuredKeyWidth > 0
        ? Math.max(estimatedKeyWidth, Math.ceil(measuredKeyWidth) + 10)
        : estimatedKeyWidth;
      const hasStaleWindow = keys.some((key) => (key.windows || []).some((window) => window.state === 'stale'));
      if (hasStaleWindow) valueChars += 2;
      const tableStyle = {
        ...STYLE.table,
        '--ustc-key-col': `${keyColumnWidth}px`,
        '--ustc-gap': wideLayout ? '6px' : '4px',
        '--ustc-value-w': `${Math.min(12, valueChars + 0.5)}ch`,
      };
      const versionTitle = updateInfo && updateInfo.updateAvailable
        ? `${t('updateAvailable')} v${updateInfo.latestVersion}`
        : updateChecking
          ? t('updateChecking')
          : t('versionCheck');
      const moveTitle = position === 'right' ? t('moveToLeft') : t('moveToRight');
      const header = h('div', { style: STYLE.header },
        h('button', {
          type: 'button',
          'data-ustc-position-toggle': '',
          'aria-label': moveTitle,
          onClick: () => {
            hideHoverTip();
            const dock = window.__dshPanelDock;
            if (dock && typeof dock.toggleSide === 'function' && panelDockHolds()) { dock.toggleSide('ustc-quota'); return; }
            // No dock (or one that does not hold this card): the old press was silently ignored.
            // Show what the dock adds and let the user install it explicitly.
            if (DSH_VERSION !== '') setDockDialogOpen(true);
          },
          onMouseEnter: (event) => { setMarkHovered(true); scheduleHoverTip(event, moveTitle, 110); },
          onMouseLeave: () => { setMarkHovered(false); hideHoverTip(); },
          onFocus: (event) => { setMarkHovered(true); scheduleHoverTip(event, moveTitle, 0); },
          onBlur: () => { setMarkHovered(false); hideHoverTip(); },
          style: STYLE.brandButton,
        }, h(TokenWorksMark, { showSwitch: markHovered || cardHovered, target: position === 'right' ? 'left' : 'right' })),
        h('span', { style: STYLE.title, 'data-ustc-title': '' }, t('title')),
        h('button', Object.assign({
          type: 'button',
          style: { ...STYLE.versionButton, opacity: updateChecking ? 0.6 : 1 },
          'aria-label': `${t('updateTitle')}: ${versionTitle}`,
          disabled: updateChecking,
          onClick: handleVersionClick,
        }, hoverTipHandlers(versionTitle, 160)),
        `v${CLIENT_VERSION}`,
        updateInfo && updateInfo.updateAvailable
          ? h('span', { style: STYLE.versionDot, 'aria-hidden': true })
          : null,
        updateNotice ? h('span', { style: STYLE.versionNote }, updateNotice) : null
        ),
        warnings.length > 0
          ? h('span', Object.assign({ style: STYLE.warn, 'aria-label': t('warnings') }, hoverTipHandlers(warnings.join('\n'), 120)), '!')
          : null,
        error && snapshot
          ? h('span', Object.assign({
            style: STYLE.warn,
            // A bare "!" with no text is invisible to screen readers and easy to miss.
            'aria-label': t('staleData') + ': ' + error,
            role: 'status',
          }, hoverTipHandlers(error, 120)), '!')
          : null,

        h('span', { style: STYLE.meta }, updated ? `${t('updatedLabel')} ${updated}` : ''),
        h('button', Object.assign({
          type: 'button',
          'aria-label': t('refresh'),
          disabled: refreshing,
          onClick: () => { load(true); },
          style: { ...STYLE.refresh, opacity: refreshing ? 0.5 : 1 },
        }, hoverTipHandlers(t('refresh'), 180)), '↻')
      );

      const staleBanner = error && snapshot
        ? h('div', { style: STYLE.hint, role: 'status' }, h('div', { style: STYLE.hintText },
          t('staleData') + ' · ' + error + ' · ' + t('retry')))
        : null;

      const restartBanner = restartNotice
        ? h('div', Object.assign({ style: STYLE.restartBanner }, hoverTipHandlers(t('restartAfterUpdateHint'), 120)),
          t('restartAfterUpdate'))
        : null;

      let body;
      if (loading && !snapshot) {
        body = h('div', { style: STYLE.hint }, h('div', { style: STYLE.hintText }, t('loading')));
      } else if (!snapshot && error) {
        body = h('div', { style: STYLE.hint },
          h('div', { style: STYLE.footerError },
            h('span', { style: STYLE.footerErrorText }, `${t('unavailable')}: ${error}`),
            h('button', { type: 'button', style: STYLE.link, onClick: () => { load(true); } }, t('retry'))
          )
        );
      } else if (keys.length === 0) {
        body = h('div', { style: STYLE.hint },
          h('div', { style: STYLE.hintTitle }, tokenworksNotReady ? t('tokenworksNotReady') : t('noProviders')),
          h('div', { style: STYLE.hintText }, tokenworksNotReady ? t('tokenworksNotReadyHint') : t('noProvidersHint'))
        );
      } else {
        body = h(React.Fragment, null,
          // The block control is revealed by CSS, so hovering works without threading React
          // state through every row renderer.
          h('style', null, '.ustc-key-row .ustc-key-toggle{opacity:0;transition:opacity 120ms linear}'
            + '.ustc-key-row:hover .ustc-key-toggle,.ustc-key-row:focus-within .ustc-key-toggle{opacity:.9}'
            + '.ustc-key-row.ustc-key-blocked .ustc-key-toggle{opacity:1}'
            + '@media (hover:none){.ustc-key-row .ustc-key-toggle{opacity:.9}}'),
          h('div', { style: tableStyle },
            h('div', { style: STYLE.legendRow },
              h('div', { key: 'corner' }),
              WINDOW_IDS.map((id) => h(React.Fragment, { key: id }, windowLegend(id))),
            ),
            keys.map((key, index) => keyRow(key, index, activeProvider, pressureForProvider))
          ),
          failed.length > 0
            ? h('div', { style: STYLE.footerError },
              h('span', { style: STYLE.footerErrorText },
                `${failed.length > 1 ? `${failed.length} keys · ` : `${failed[0].label || failed[0].provider}: `}${errorText(failed[0].error, failed[0].errorDetail)}`),
              h('button', { type: 'button', style: STYLE.link, onClick: () => { load(true); } }, t('retry'))
            )
            : null
        );
      }

      const updateModal = updateOpen && updateInfo
        ? h('div', {
          style: STYLE.modalOverlay,
          onMouseDown: (event) => {
            if (event.target === event.currentTarget && !updateApplying) setUpdateOpen(false);
          },
        },
        h('div', {
          style: STYLE.modal,
          role: 'dialog',
          'aria-modal': 'true',
          'aria-label': t('updateTitle'),
          onMouseDown: (event) => event.stopPropagation(),
        },
        h('div', { style: STYLE.modalTitle }, t('updateTitle')),
        h('div', { style: STYLE.modalVersion },
          `${t('updateCurrent')} v${CLIENT_VERSION}  →  ${t('updateLatest')} v${updateInfo.latestVersion}`
        ),
        updateInfo.updateAvailable && !updateRestartPending && !DSH_HOT_UPDATE
          ? h('div', {
            style: STYLE.updateWarning,
            role: 'alert',
            'aria-live': 'assertive',
          },
          h('span', { style: STYLE.updateWarningIcon, 'aria-hidden': true }, '⚠'),
          h('div', { style: STYLE.updateWarningBody },
            h('div', { style: STYLE.updateWarningTitle }, t('preinstallWarningTitle')),
            h('div', { style: STYLE.updateWarningText }, t('preinstallWarning'))
          ))
          : null,
        updateInfo.releaseNotes
          ? h('div', { style: STYLE.modalNotes }, updateInfo.releaseNotes)
          : null,
        updateInfo.releaseUrl
          ? h('a', {
            href: updateInfo.releaseUrl,
            target: '_blank',
            rel: 'noreferrer',
            style: { fontSize: 9, color: 'var(--dsw-alias-brand-primary)', textDecoration: 'none' },
          }, t('updateReleaseLink'))
          : null,
        h('div', { style: STYLE.modalHint },
          updateProviderText(t, updateInfo.provider && updateInfo.provider.id)
        ),
        !updateInfo.canApply && updateInfo.spec
          ? h('div', { style: STYLE.specText }, updateInfo.spec)
          : null,
        updateError ? h('div', { style: STYLE.modalError }, updateError) : null,
        updateResult
          ? h('div', { style: updateRestartPending ? STYLE.modalRestart : STYLE.modalHint }, updateResult)
          : null,
        h('div', { style: STYLE.modalActions },
          updateRestartPending
            ? h('button', {
              type: 'button',
              style: STYLE.primaryButton,
              onClick: () => setUpdateOpen(false),
            }, t('updateClose'))
            : h(React.Fragment, null,
              h('button', {
                type: 'button',
                style: STYLE.secondaryButton,
                disabled: updateApplying,
                onClick: () => setUpdateOpen(false),
              }, t('updateCancel')),
              !updateInfo.canApply && updateInfo.spec
                ? h('button', {
                  type: 'button',
                  style: STYLE.secondaryButton,
                  disabled: updateApplying,
                  onClick: copyUpdateSpec,
                }, t('updateCopy'))
                : null,
              updateInfo.canApply
                ? h('button', {
                  type: 'button',
                  style: { ...STYLE.primaryButton, opacity: updateApplying ? 0.6 : 1 },
                  disabled: updateApplying,
                  onClick: applyUpdate,
                }, updateApplying ? t('updateApplying') : t('updateNow'))
                : null
            )
        )
        ))
        : null;

      const dockHintRow = showDockHint
        ? h('div', { style: STYLE.dockHintRow, 'data-ustc-dock-hint-row': '' },
          h('button', {
            type: 'button',
            'data-ustc-dock-hint': '',
            'aria-label': t('dockDialogTitle'),
            onClick: () => setDockDialogOpen(true),
            style: STYLE.dockHint,
          }, t('dockHint')),
          h('button', Object.assign({
            type: 'button',
            'data-ustc-dock-hint-close': '',
            'aria-label': t('dockHintClose'),
            onClick: dismissDockHint,
            style: STYLE.dockHintClose,
          }, hoverTipHandlers(t('dockHintClose'), 160)), '×')
        )
        : null;
      const dockDialog = dockDialogOpen && dockHintAvailable
        ? h('div', {
          style: STYLE.modalOverlay,
          onMouseDown: (event) => {
            if (event.target === event.currentTarget && !dockInstalling) setDockDialogOpen(false);
          },
        },
        h('div', {
          style: { ...STYLE.modal, 'data-ustc-dock-dialog': '' },
          role: 'dialog',
          'aria-modal': 'true',
          'aria-label': t('dockDialogTitle'),
          onMouseDown: (event) => event.stopPropagation(),
        },
        h('div', { style: STYLE.modalTitle }, t('dockDialogTitle')),
        h('div', { style: STYLE.dockDialogLead }, t('dockDialogLead')),
        dockInstalled
          ? h('div', { style: STYLE.dockDialogOk, role: 'status' }, t('dockDialogInstalled'))
          : null,
        dockInstallError
          ? h('div', { style: STYLE.dockDialogError, role: 'alert' }, t('dockDialogFailed') + ': ' + dockInstallError)
          : null,
        h('div', { style: STYLE.dockDialogManual }, t('dockDialogManual')),
        h('div', { style: STYLE.modalActions },
          h('a', {
            href: 'https://github.com/Awenforever/dsh-panel-dock#readme',
            target: '_blank',
            rel: 'noreferrer',
            style: STYLE.dockDialogLink,
          }, t('dockDialogReadme')),
          h('button', {
            type: 'button',
            disabled: dockInstalling,
            onClick: () => setDockDialogOpen(false),
            style: STYLE.secondaryButton,
          }, t('dockDialogClose')),
          h('button', {
            type: 'button',
            'data-ustc-dock-install': '',
            disabled: dockInstalling || dockInstalled,
            onClick: installPanelDock,
            style: { ...STYLE.primaryButton, opacity: dockInstalling || dockInstalled ? 0.6 : 1 },
          }, dockInstalling ? t('dockDialogInstalling') : t('dockDialogPrimary'))
        )
        ))
        : null;

      return h(React.Fragment, null,
        h('div', Object.assign({}, dockProps, {
          style: Object.assign({},
            STYLE.root,
            dockHoldsCard ? {} : STYLE.surface,
            placement === 'right' ? STYLE.rootDocked : {},
            styleProp || {}),
          ref: rootRef,
          role: 'group',
          'aria-label': t('title'),
          'data-ustc-quota-root': '',
          onMouseEnter: () => { setCardHovered(true); },
          onMouseLeave: () => { setCardHovered(false); setMarkHovered(false); hideHoverTip(); },
        }),
        header,
        restartBanner,
        body,
        dockHintRow,
        updateModal,
        dockDialog
        ),
        hoverTip ? h(QuotaHoverTip, { key: hoverTip.id, tip: hoverTip }) : null
      );
    }

    function versionParts(value) {
      return String(value || '')
        .split('.')
        .map((part) => parseInt(part, 10))
        .filter((part) => Number.isFinite(part));
    }

    function isNewerVersion(candidate, current) {
      const left = versionParts(candidate);
      const right = versionParts(current);
      const length = Math.max(left.length, right.length);
      for (let index = 0; index < length; index += 1) {
        const a = left[index] || 0;
        const b = right[index] || 0;
        if (a !== b) return a > b;
      }
      return false;
    }

    // The restart banner is for carriers that keep serving the client bundle the
    // page booted with: only a host package newer than the loaded client proves
    // the page still runs stale code. A fresh launch carries the same version in
    // both places, and a downgraded package is not newer, so neither asks for a
    // restart that already happened.
    function needsRestartForStaleClient(snapshot) {
      if (DSH_HOT_UPDATE) return false;
      const hostVersion = snapshot && typeof snapshot.pluginVersion === 'string' ? snapshot.pluginVersion : '';
      return hostVersion ? isNewerVersion(hostVersion, CLIENT_VERSION) : false;
    }

    function normalizeUpdateInfo(value) {
      if (!value || typeof value !== 'object' || typeof value.latestVersion !== 'string') return null;
      const latest = value.latestVersion.trim().replace(/^v/i, '');
      if (!latest) return null;
      return {
        ...value,
        latestVersion: latest,
        spec: typeof value.spec === 'string' && value.spec
          ? value.spec
          : `https://github.com/Awenforever/dsh-ustc-quota/archive/refs/tags/v${latest}.tar.gz`,
        releaseUrl: typeof value.releaseUrl === 'string' && value.releaseUrl
          ? value.releaseUrl
          : `https://github.com/Awenforever/dsh-ustc-quota/releases/tag/v${latest}`,
        releaseNotes: typeof value.releaseNotes === 'string' ? value.releaseNotes : '',
      };
    }

    function updateProviderText(t, id) {
      if (id === 'official-plugin-updates') return t('updateProviderOfficial');
      if (id === 'dsh-plugin-manager') return t('updateProviderManager');
      return t('updateProviderManual');
    }

    // TokenWorks applies a new Host bundle live but does not necessarily make
    // the already-open renderer load the new client module. The new Host reports
    // its package version in the snapshot; the previous client reloads the page
    // once when it sees a newer Host version. If the carrier caches the module
    // even across a page reload, only a full app restart can replace it.
    function reloadForHostVersion(hostVersion) {
      if (holdHostReload) return;
      if (typeof window === 'undefined' || typeof hostVersion !== 'string') return;
      if (!isNewerVersion(hostVersion, CLIENT_VERSION)) return;
      if (typeof sessionStorage !== 'undefined') {
        try {
          if (sessionStorage.getItem(HOST_VERSION_KEY) === hostVersion) return;
          sessionStorage.setItem(HOST_VERSION_KEY, hostVersion);
        } catch {
          // Storage unavailable: fall through and reload once.
        }
      }
      setTimeout(() => {
        try {
          window.location.reload();
        } catch {
          // Reload blocked by the carrier.
        }
      }, 120);
    }

    // A newly installed/updated client module may be HMR-loaded into an
    // already-running page. Reload that page once so the new sidebar layout is
    // applied from a clean boot. A fresh document already has this bundle, and
    // sessionStorage prevents a reload loop if localStorage is unavailable.
    function reloadOnceAfterClientUpdate() {
      if (typeof window === 'undefined' || typeof localStorage === 'undefined') return;
      try {
        if (localStorage.getItem(CLIENT_VERSION_KEY) === CLIENT_VERSION) return;
        localStorage.setItem(CLIENT_VERSION_KEY, CLIENT_VERSION);
        if (typeof performance !== 'undefined' && performance.now() < 10000) return;
        if (typeof sessionStorage !== 'undefined') {
          if (sessionStorage.getItem(CLIENT_RELOAD_KEY) === CLIENT_VERSION) return;
          sessionStorage.setItem(CLIENT_RELOAD_KEY, CLIENT_VERSION);
        }
        setTimeout(() => {
          try {
            window.location.reload();
          } catch {
            // Reload blocked by the carrier; the card is already registered.
          }
        }, 120);
      } catch {
        // Storage/reload unavailable: keep the current page.
      }
    }

    // Safety net: if panel-dock is not active yet (a freshly added bundle only
    // loads after a DSH restart), the card must still be reachable. This legacy
    // seat renders nothing once the dock is present, so the card never appears
    // twice.
    // 3.25.0 fallback contract shared with dsh-loci / dsh-codex-advisor:
    // when no [data-dsh-panel-dock] exists, cards live in one vertical stack at the bottom of
    // the left sidebar, above the user footer: [data-dsh-card-stack] (whoever is first creates it).
    function ensureCardStack() {
      if (typeof document === 'undefined') return null;
      const existing = document.querySelector('[data-dsh-card-stack]');
      if (existing) return existing;
      const slot = document.querySelector('[data-slot="sidebar.footer.action"]');
      let area = null;
      if (slot && slot.parentElement) {
        const actions = slot.parentElement;
        const parent = actions.parentElement;
        area = parent && parent.children && parent.children.length >= 2 ? parent : actions;
      }
      if (!area) return null;
      const stack = document.createElement('div');
      stack.setAttribute('data-dsh-card-stack', 'sidebar-footer-stack');
      stack.style.cssText = 'display:flex;flex-direction:column;gap:8px;width:100%;min-width:0;box-sizing:border-box;';
      if (area.children && area.children.length >= 2) area.insertBefore(stack, area.lastElementChild);
      else area.appendChild(stack);
      return stack;
    }

    function QuotaFallback(props) {
      // One predicate: draw the native fallback unless the dock HOLDS this card. A dock that is
      // reloading exists without any registration for a moment; testing only the global left
      // neither surface drawing the card (panel-dock README, "Fallback and discovery contract").
      const docked = usePanelDockHolds();
      const [stackEl, setStackEl] = React.useState(null);
      React.useEffect(() => {
        if (docked) { setStackEl(null); return undefined; }
        let stopped = false;
        const sync = () => {
          if (stopped) return;
          try {
            // A present dock (even if it does not hold us yet) keeps the legacy inline fallback.
            if (document.querySelector('[data-dsh-panel-dock]')) { setStackEl(null); return; }
            const el = ensureCardStack();
            setStackEl((prev) => (el && el.isConnected ? el : null));
          } catch { setStackEl(null); }
        };
        sync();
        const timer = setInterval(sync, 1500);
        return () => { stopped = true; clearInterval(timer); };
      }, [docked]);
      if (docked) return null;
      const t = typeof props.t === 'function' ? props.t : fallbackT;
      const inStack = Boolean(stackEl && ReactDOM && typeof ReactDOM.createPortal === 'function');
      const strip = h(QuotaStrip, Object.assign({}, props, {
        t,
        placement: 'left',
        visible: true,
        style: inStack
          ? { width: '100%', minWidth: 0, margin: 0, order: 30 }
          : { flex: '0 0 100%', width: '100%', minWidth: 0, margin: '0 0 6px' },
      }));
      return inStack ? ReactDOM.createPortal(strip, stackEl) : strip;
    }

    // The card is a panel-dock panel: the dock owns geometry and remembers which
    // side the user picked; this file only renders content.
    function QuotaPanel(props) {
      const t = typeof props.t === 'function' ? props.t : fallbackT;
      const dock = typeof window !== 'undefined' ? window.__dshPanelDock : null;
      const side = dock && typeof dock.getSide === 'function' ? dock.getSide('ustc-quota') : 'left';
      return h(QuotaStrip, Object.assign({}, props, { t, placement: side, visible: true }));
    }

    return {
      inject: ['slots', 'locale'],
      apply(ctx) {
        clientCtx = ctx;
        reloadOnceAfterClientUpdate();
        ctx.effect(() => ctx.locale.register(NS, { zh, en }), 'dsh-ustc-quota: locale dictionaries');
        const t = ctx.locale.bind(NS);
        fallbackT = t;
        ctx.slots.inject(SESSION_SLOT, () => ctx.slots.register({
          name: SESSION_SLOT,
          id: SESSION_PROBE_ID,
          order: -1000,
        }, SessionProbe));
        ctx.slots.inject(ROW_TINT_SLOT, () => ctx.slots.register({
          name: ROW_TINT_SLOT,
          id: 'ustc-key-tint',
          order: 0,
        }, RowKeyTint));
        ctx.slots.inject(SLOT, () => ctx.slots.register({
          name: SLOT,
          id: 'ustc-quota',
          order: 0,
          locale: NS,
          inject: () => ({ t }),
        }, QuotaFallback));
        ctx.effect(() => {
          // dsh-panel-dock contract #2: re-read, never capture. Retry 250ms → 2s with back-off while
          // the dock is missing or does not hold this card; listen for ready/gone and subscribe so
          // a dock reload or a replacement is re-registered within a movement; the disposer is tied
          // to the dock instance that handed it out. No attempt ceiling: the user may enable the
          // companion at any time, and a bounded retry left the card out of the dock for good.
          let disposed = false;
          let timer = 0;
          let delay = 250;
          let definedOn = null;
          let dispose = null;
          let subscribed = null;
          let unsubscribe = null;
          let ensuring = false;
          const clearTimer = () => { if (timer) { clearTimeout(timer); timer = 0; } };
          const dropDefinition = () => {
            if (dispose) { try { dispose(); } catch { /* the dock may already be gone */ } }
            dispose = null;
            definedOn = null;
          };
          const dropSubscription = () => {
            if (unsubscribe) { try { unsubscribe(); } catch { /* old dock is gone */ } }
            unsubscribe = null;
            subscribed = null;
          };
          const schedule = () => {
            if (disposed || timer) return;
            timer = setTimeout(() => { timer = 0; ensure(); }, delay);
            if (typeof timer.unref === 'function') timer.unref();
            delay = Math.min(2_000, delay * 2);
          };
          const definePanel = (dock) => {
            dropDefinition();
            definedOn = dock;
            try {
              dispose = dock.define({
                id: 'ustc-quota',
                title: t('title'),
                order: 10,
                side: 'left',
                // Below 280px the 24h column drops its digits (`≈ 35.9/1…`), measured on a
                // real board at 264/280. The dock promises not to render the band narrower
                // than this and only takes the difference from the conversation.
                minWidth: 280,
                height: 'auto',
                component: (props) => h(QuotaPanel, Object.assign({}, props, { t })),
              });
            } catch (error) {
              console.error('dsh-ustc-quota: panel registration failed', error);
              dispose = null;
              definedOn = null;
            }
          };
          function ensure() {
            if (disposed || ensuring) return;
            ensuring = true;
            try {
              const dock = typeof window === 'undefined' ? null : window.__dshPanelDock;
              if (!dock) {
                dropDefinition();
                dropSubscription();
                schedule();
                return;
              }
              if (subscribed !== dock) {
                dropSubscription();
                subscribed = dock;
                if (typeof dock.subscribe === 'function') {
                  try {
                    unsubscribe = dock.subscribe(() => {
                      if (disposed || ensuring) return;
                      // Registration changes: a cleared registry or a dropped entry must be
                      // redefined, not left for the next unrelated event.
                      if (!panelDockHolds()) ensure();
                    });
                  } catch { unsubscribe = null; subscribed = null; }
                } else {
                  subscribed = null;
                }
              }
              if (definedOn === dock && dispose && panelDockHolds()) { delay = 250; clearTimer(); return; }
              definePanel(dock);
              if (panelDockHolds()) { delay = 250; clearTimer(); return; }
              schedule();
            } finally {
              ensuring = false;
            }
          }
          const onReady = () => { delay = 250; clearTimer(); ensure(); };
          const onGone = () => { clearTimer(); dropDefinition(); dropSubscription(); delay = 250; schedule(); };
          window.addEventListener('dsh-panel-dock-ready', onReady);
          window.addEventListener('dsh-panel-dock-gone', onGone);
          ensure();
          return () => {
            disposed = true;
            clearTimer();
            window.removeEventListener('dsh-panel-dock-ready', onReady);
            window.removeEventListener('dsh-panel-dock-gone', onGone);
            dropSubscription();
            dropDefinition();
          };
        }, 'dsh-ustc-quota: panel');
      },
    };
  },
});
