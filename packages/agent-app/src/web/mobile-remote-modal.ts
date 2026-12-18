import type { AgentApiClient, RemoteStatusResponse } from './api-client';
import { el, replaceContent } from './dom';
import { getLocale } from './i18n';
import { svgIcon } from './icons';
import { nativeCopyText } from './native-bridge';
import type { AppStore } from './state';

const SVG_NS = 'http://www.w3.org/2000/svg';

function renderQrSvg(matrix: boolean[][], sizePx = 196): SVGSVGElement {
  const n = matrix.length;
  const quiet = 4;
  const total = n + quiet * 2;
  const svg = document.createElementNS(SVG_NS, 'svg');
  svg.setAttribute('viewBox', `0 0 ${total} ${total}`);
  svg.setAttribute('width', String(sizePx));
  svg.setAttribute('height', String(sizePx));
  svg.setAttribute('role', 'img');
  svg.setAttribute('aria-label', 'VeloSwarm Mobile Pairing QR Code');
  svg.setAttribute('class', 'remote-qr-svg');

  const bg = document.createElementNS(SVG_NS, 'rect');
  bg.setAttribute('x', '0');
  bg.setAttribute('y', '0');
  bg.setAttribute('width', String(total));
  bg.setAttribute('height', String(total));
  bg.setAttribute('rx', '2');
  bg.setAttribute('fill', '#ffffff');
  svg.appendChild(bg);

  // Merge adjacent dark modules per row into single <path> for crisp zero-seam rendering
  const parts: string[] = [];
  for (let r = 0; r < n; r += 1) {
    let c = 0;
    while (c < n) {
      if (!matrix[r][c]) {
        c += 1;
        continue;
      }
      const start = c;
      while (c < n && matrix[r][c]) c += 1;
      const run = c - start;
      parts.push(`M${start + quiet},${r + quiet}h${run}v1h-${run}z`);
    }
  }
  const path = document.createElementNS(SVG_NS, 'path');
  path.setAttribute('d', parts.join(''));
  path.setAttribute('fill', '#071926');
  svg.appendChild(path);
  return svg;
}

export class MobileRemoteModal {
  private readonly api: AgentApiClient;
  private readonly store: AppStore;
  private readonly onStatusChanged: (enabled: boolean) => void;
  private backdropEl: HTMLElement | null = null;
  private bodyEl: HTMLElement | null = null;
  private status: RemoteStatusResponse | null = null;
  private selectedHost = '';
  private busy = false;
  private pollTimer: number | null = null;
  private readonly onKeyDownBound: (ev: KeyboardEvent) => void;

  constructor(
    api: AgentApiClient,
    store: AppStore,
    onStatusChanged: (enabled: boolean) => void
  ) {
    this.api = api;
    this.store = store;
    this.onStatusChanged = onStatusChanged;
    this.onKeyDownBound = (ev: KeyboardEvent) => {
      if (ev.key === 'Escape' && this.backdropEl) {
        this.close();
      }
    };
  }

  async open(): Promise<void> {
    if (!this.backdropEl) {
      const bodyEl = el('div', { className: 'remote-modal-body' });
      const card = el(
        'div',
        {
          className: 'remote-modal-card',
          on: { click: (ev: MouseEvent) => ev.stopPropagation() },
        },
        bodyEl
      );
      const backdrop = el(
        'div',
        {
          className: 'modal-backdrop remote-modal-backdrop',
          on: { click: () => this.close() },
        },
        card
      );
      document.body.appendChild(backdrop);
      this.backdropEl = backdrop;
      this.bodyEl = bodyEl;
      window.addEventListener('keydown', this.onKeyDownBound);
    }
    this.renderLoading();
    await this.refresh();
    if (this.pollTimer !== null) window.clearInterval(this.pollTimer);
    this.pollTimer = window.setInterval(() => {
      if (this.backdropEl && !this.busy) void this.refresh();
    }, 5000);
  }

  close(): void {
    if (this.pollTimer !== null) {
      window.clearInterval(this.pollTimer);
      this.pollTimer = null;
    }
    window.removeEventListener('keydown', this.onKeyDownBound);
    if (this.backdropEl) {
      this.backdropEl.remove();
      this.backdropEl = null;
      this.bodyEl = null;
    }
  }

  async syncBadgeStatus(): Promise<void> {
    try {
      const res = await this.api.getRemoteStatus();
      this.status = res.remote;
      this.onStatusChanged(Boolean(res.remote?.enabled));
    } catch {
      // ignore when daemon offline
    }
  }

  private async refresh(): Promise<void> {
    try {
      const res = await this.api.getRemoteStatus(this.selectedHost || undefined);
      this.status = res.remote;
      if (!this.selectedHost && res.remote.urls.length > 0) {
        this.selectedHost = res.remote.urls[0].host;
      }
      this.onStatusChanged(Boolean(res.remote.enabled));
      this.render();
    } catch (err) {
      if (!this.bodyEl) return;
      const isEn = getLocale() === 'en-US';
      replaceContent(
        this.bodyEl,
        el('div', { className: 'remote-modal-head' },
          el('strong', { text: isEn ? 'Mobile Remote Control' : '手机远程遥控' }),
          el('button', {
            className: 'icon-pill-btn',
            attrs: { type: 'button', title: 'Close' },
            on: { click: () => this.close() },
          }, svgIcon('close', 15))
        ),
        el('p', {
          className: 'muted-xs',
          text: err instanceof Error ? err.message : (isEn ? 'Daemon unavailable' : '本地守护进程未连接'),
        })
      );
    }
  }

  private async toggleSharing(enable: boolean): Promise<void> {
    if (this.busy) return;
    this.busy = true;
    this.render();
    const isEn = getLocale() === 'en-US';
    try {
      const res = enable
        ? await this.api.startRemoteBridge(this.selectedHost || undefined)
        : await this.api.stopRemoteBridge();
      this.status = res.remote;
      this.onStatusChanged(Boolean(res.remote.enabled));
      this.store.pushToast(
        enable ? 'success' : 'info',
        enable
          ? isEn
            ? 'Mobile remote bridge online'
            : '手机局域网遥控已开启'
          : isEn
            ? 'Mobile sharing paused'
            : '已暂停手机远程共享',
        enable
          ? isEn
            ? 'Scan the QR code from your phone to connect'
            : '手机扫码即可实时监控舰队、语音发指令与一键审批'
          : isEn
            ? 'All LAN listeners have been closed'
            : '局域网监听端口已立即关闭'
      );
    } catch (err) {
      this.store.pushToast(
        'error',
        isEn ? 'Failed to toggle remote bridge' : '切换手机遥控状态失败',
        err instanceof Error ? err.message : String(err)
      );
    } finally {
      this.busy = false;
      this.render();
    }
  }

  private async rotateToken(): Promise<void> {
    if (this.busy) return;
    this.busy = true;
    this.render();
    const isEn = getLocale() === 'en-US';
    try {
      const res = await this.api.rotateRemoteToken(this.selectedHost || undefined);
      this.status = res.remote;
      this.store.pushToast(
        'success',
        isEn ? 'Pairing code rotated' : '配对码与令牌已重置',
        isEn ? 'Previously paired phones have been signed out' : '旧手机会话已全部失效，请重新扫码'
      );
    } catch (err) {
      this.store.pushToast(
        'error',
        isEn ? 'Failed to rotate token' : '重置配对码失败',
        err instanceof Error ? err.message : String(err)
      );
    } finally {
      this.busy = false;
      this.render();
    }
  }

  private async copyPairingUrl(url: string): Promise<void> {
    const isEn = getLocale() === 'en-US';
    const copied = await nativeCopyText(url);
    if (!copied && navigator.clipboard?.writeText) {
      try {
        await navigator.clipboard.writeText(url);
      } catch {
        // ignore
      }
    }
    this.store.pushToast(
      'success',
      isEn ? 'Pairing URL copied' : '已复制手机配对链接',
      url.split('?')[0]
    );
  }

  private renderLoading(): void {
    if (!this.bodyEl) return;
    const isEn = getLocale() === 'en-US';
    replaceContent(
      this.bodyEl,
      el('div', { className: 'remote-modal-head' },
        el('div', { className: 'remote-modal-title' },
          svgIcon('smartphone', 17),
          el('span', { text: isEn ? 'Mobile Remote Control' : '手机远程遥控（局域网 PWA）' })
        ),
        el('button', {
          className: 'icon-pill-btn',
          attrs: { type: 'button' },
          on: { click: () => this.close() },
        }, svgIcon('close', 15))
      ),
      el('p', { className: 'muted-xs', text: isEn ? 'Checking local network...' : '正在检测局域网地址...' })
    );
  }

  private render(): void {
    if (!this.bodyEl || !this.status) return;
    const st = this.status;
    const isEn = getLocale() === 'en-US';
    const activeUrl =
      st.urls.find((u) => u.host === this.selectedHost)?.url || st.primaryUrl || '';

    const head = el(
      'div',
      { className: 'remote-modal-head' },
      el(
        'div',
        { className: 'remote-modal-title' },
        svgIcon('smartphone', 17),
        el('span', { text: isEn ? 'Mobile Remote Control' : '手机远程遥控' }),
        el(
          'span',
          { className: `remote-status-badge${st.enabled ? ' is-live' : ''}` },
          el('span', { className: 'remote-sonar-dot' }),
          el('span', {
            text: st.enabled
              ? isEn
                ? `Live · ${st.connectedClients} device(s)`
                : `共享在线 · ${st.connectedClients} 台已连`
              : isEn
                ? 'Paused'
                : '已暂停共享',
          })
        )
      ),
      el(
        'button',
        {
          className: 'icon-pill-btn',
          attrs: { type: 'button', title: isEn ? 'Close' : '关闭' },
          on: { click: () => this.close() },
        },
        svgIcon('close', 15)
      )
    );

    const subtitle = el('p', {
      className: 'remote-modal-sub',
      text: isEn
        ? 'Leave the desk and keep your multi-agent swarm moving. Scan once on iPhone, iPad, or Android over Wi-Fi or Tailscale for live output, voice commands, draft recovery, and 1-tap approvals.'
        : '离开工位也能掌控全局：手机/iPad 在同一 Wi-Fi 或 Tailscale 下扫码直连，实时查看多 Agent 舰队输出、语音发指令（草稿防丢）并一键处理编队与密码箱审批。',
    });

    const toggleRow = el(
      'div',
      { className: 'remote-toggle-bar' },
      el(
        'div',
        { className: 'remote-toggle-copy' },
        el('strong', {
          text: st.enabled
            ? isEn
              ? `Listening on LAN port ${st.port}`
              : `正在局域网端口 ${st.port} 提供加密遥控`
            : isEn
              ? 'Remote sharing is paused by default'
              : '默认关闭局域网监听，零被动暴露',
        }),
        el('span', {
          className: 'muted-xs',
          text: st.enabled
            ? isEn
              ? 'Click Pause Sharing anytime to immediately close all phone connections.'
              : '随时点击「暂停共享」可立刻切断所有手机连接并关闭端口。'
            : isEn
              ? 'Turn on sharing to generate an offline QR code and 6-digit pairing PIN.'
              : '开启后将在本地生成离线二维码与 6 位配对码，数据全程不经过任何第三方服务器。',
        })
      ),
      el(
        'button',
        {
          className: st.enabled ? 'btn btn-danger btn-sm' : 'btn btn-primary btn-sm',
          attrs: { type: 'button', disabled: this.busy },
          on: { click: () => void this.toggleSharing(!st.enabled) },
        },
        svgIcon(st.enabled ? 'stop' : 'radio', 14),
        el('span', {
          text: this.busy
            ? isEn
              ? 'Working...'
              : '处理中...'
            : st.enabled
              ? isEn
                ? 'Pause Sharing'
                : '暂停共享'
              : isEn
                ? 'Start Sharing'
                : '开启手机遥控',
        })
      )
    );

    if (!st.enabled) {
      replaceContent(this.bodyEl, head, subtitle, toggleRow);
      return;
    }

    const ifacePills =
      st.urls.length > 1
        ? el(
            'div',
            { className: 'remote-iface-row' },
            ...st.urls.map((u) =>
              el('button', {
                className: `remote-iface-pill${u.host === this.selectedHost ? ' is-active' : ''}`,
                text: `${u.label} · ${u.host}`,
                attrs: { type: 'button' },
                on: {
                  click: () => {
                    this.selectedHost = u.host;
                    void this.refresh();
                  },
                },
              })
            )
          )
        : null;

    const qrBox = el(
      'div',
      { className: 'remote-pair-grid' },
      el(
        'div',
        { className: 'remote-qr-frame' },
        st.qrMatrix && st.qrMatrix.length > 0 ? renderQrSvg(st.qrMatrix, 192) : null
      ),
      el(
        'div',
        { className: 'remote-pair-info' },
        el('div', { className: 'remote-pin-card' },
          el('span', { className: 'muted-xs', text: isEn ? '6-Digit Fallback PIN' : '6 位备用配对码' }),
          el('strong', { className: 'remote-pin-code', text: `${st.pin.slice(0, 3)} ${st.pin.slice(3)}` })
        ),
        el('div', { className: 'remote-url-box' },
          el('code', { text: activeUrl.split('?')[0] })
        ),
        el('div', { className: 'remote-pair-actions' },
          el(
            'button',
            {
              className: 'btn btn-primary btn-sm',
              attrs: { type: 'button' },
              on: { click: () => void this.copyPairingUrl(activeUrl) },
            },
            svgIcon('copy', 13),
            el('span', { text: isEn ? 'Copy Pairing Link' : '复制免密配对链接' })
          ),
          el(
            'button',
            {
              className: 'btn btn-sm',
              attrs: { type: 'button', disabled: this.busy },
              on: { click: () => void this.rotateToken() },
            },
            svgIcon('refresh', 13),
            el('span', { text: isEn ? 'Rotate Code' : '重置配对码' })
          )
        ),
        el('p', {
          className: 'muted-xs',
          text: isEn
            ? 'Tip: On iPhone Safari or Android Chrome, tap Share -> Add to Home Screen to launch like a native app.'
            : '提示：iPhone Safari / Android 浏览器打开后点击「添加到主屏幕」，即可像原生 App 一样全屏使用。',
        })
      )
    );

    replaceContent(this.bodyEl, head, subtitle, toggleRow, ifacePills, qrBox);
  }
}
