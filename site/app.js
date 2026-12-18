(function () {
  const PILLARS = {
    zh: [
      {
        title: '异构多 Agent 任务画布 + 隔离 Worktree Model Arena',
        desc: '在自由画布、分屏与看板视图中实时编排 Antigravity、Claude Code、Codex 与 Ollama；悬停透视浏览器与终端进度，并通过独立 Git Worktree 横向对比多个模型方案。',
        bullets: [
          '每个候选模型自动分配独立 Git Worktree，互不污染主工作区',
          '确定性交付物质量门禁校验产物、命令退出码与真实改动',
          '一键导出 PNG / Markdown 对比战报，采纳前自动创建时光机快照',
        ],
        img: './assets/preview-diff-review.png',
      },
      {
        title: '本地双向模型路由 + 429/503 故障转移与 CLI 同步',
        desc: '内置 OpenAI Chat/Responses 与 Anthropic Messages 实时双向协议网关（含流式 SSE），多通道自动故障转移，并为 Claude Code / Codex 提供可视化 Diff 配置接入与无损还原。',
        bullets: [
          '主通道触发 429 限流或 503 异常时自动切换备用上游通道',
          '无需手改环境变量或 TOML/JSON，一键接入与无损回滚原配置',
          '密钥本地脱敏存储，支持连通性探测与余额/模型列表发现',
        ],
        img: './assets/features.png',
      },
      {
        title: 'VeloVault 零知识凭据库与域名校验盲填',
        desc: '采用 scrypt(2^17) + AES-256-GCM 本地加密保存登录凭据、API Key 与 TOTP，明文永不进入大模型上下文，由守护进程按域名严格校验后直接注入页面。',
        bullets: [
          '支持 Bitwarden JSON 导入、TOTP 动态验证码与 Touch ID 双因子导出',
          '严格 eTLD+1 域名匹配拦截仿冒钓鱼站点，高风险域名强制人工审批',
          '内置加密 AI API Key 存活探活、剪贴板自动清理与零泄露审计日志',
        ],
        img: './assets/preview-hub-mcp.png',
      },
      {
        title: '跨 Agent 会话接管、手机遥控与可扩展生态',
        desc: '统一扫描本机 Antigravity、Claude Code 与 Codex 会话历史一键续跑；支持按需开启的局域网手机遥控 PWA，并在扩展中心按需启用 Obsidian 桥接、IM 机器人与工作流。',
        bullets: [
          '智能休眠回收空闲浏览器/沙箱内存，追问或接管时无损恢复',
          '手机遥控默认关闭，开启后支持离线二维码 + 6 位 PIN 扫码审批',
          '扩展中心完整保留 Obsidian 知识库连接器、飞书/Slack 机器人与 Skills Hub',
        ],
        img: './assets/preview-memory-radar.png',
      },
    ],
    en: [
      {
        title: 'Heterogeneous Swarm Canvas + Isolated Worktree Model Arena',
        desc: 'Coordinate Antigravity, Claude Code, Codex, and Ollama across freeform canvas, split-pane, and board views with live browser/terminal peek and isolated Git worktree comparisons.',
        bullets: [
          'Every Model Arena candidate runs in its own isolated Git worktree',
          'Deterministic deliverable quality gate verifies real files and exit codes',
          'Export shareable PNG / Markdown Arena Reports and merge with Time Machine snapshots',
        ],
        img: './assets/preview-diff-review.png',
      },
      {
        title: 'Bidirectional Model Router, 429/503 Failover & One-Click CLI Sync',
        desc: 'Real-time local translation between OpenAI Chat/Responses and Anthropic Messages (with streaming SSE), automatic failover across upstream pools, and diff-previewed CLI config sync.',
        bullets: [
          'Automatic failover on 429 rate limits and 503 upstream outages',
          'Visual diff preview, one-click apply, and byte-for-byte restore for local CLIs',
          'Masked credential storage with live endpoint health and model discovery',
        ],
        img: './assets/features.png',
      },
      {
        title: 'VeloVault Zero-Knowledge Autofill & Encrypted API Key Manager',
        desc: 'Encrypt credentials, API keys, and TOTP secrets locally with scrypt(2^17) and AES-256-GCM. Agents receive metadata only while the daemon injects credentials after domain checks.',
        bullets: [
          'Bitwarden JSON import, RFC 6238 TOTP, and macOS Touch ID dual-factor export',
          'Strict eTLD+1 anti-phishing domain matching plus human approval on high-risk sites',
          'Live AI API key liveness probes, clipboard auto-clear, and zero-leak audit trail',
        ],
        img: './assets/preview-hub-mcp.png',
      },
      {
        title: 'Cross-Agent History Takeover, Opt-In Mobile Remote & Extensions',
        desc: 'Scan and resume local Antigravity, Claude Code, and Codex sessions from one tree, monitor runs via an opt-in LAN Mobile Remote PWA, and toggle optional extensions anytime.',
        bullets: [
          'Smart hibernation frees idle browser and sandbox memory and thaws cleanly on demand',
          'Mobile Remote is paused by default; opt in with offline QR + 6-digit PIN pairing',
          'Extensions & Labs keeps Obsidian Bridge, IM Bots, Workflows, and Skills Hub ready on demand',
        ],
        img: './assets/preview-memory-radar.png',
      },
    ],
  };

  let currentLang = 'zh';
  let currentPillar = 0;

  const langBtn = document.getElementById('langToggle');
  const themeBtn = document.getElementById('themeToggle');
  const pillarTabs = Array.from(document.querySelectorAll('.pillar-tab'));
  const pillarTitle = document.getElementById('pillarTitle');
  const pillarDesc = document.getElementById('pillarDesc');
  const pillarBullets = document.getElementById('pillarBullets');
  const pillarImg = document.getElementById('pillarImg');

  function renderPillar(index) {
    currentPillar = index;
    const item = PILLARS[currentLang][index] || PILLARS[currentLang][0];
    if (pillarTitle) pillarTitle.textContent = item.title;
    if (pillarDesc) pillarDesc.textContent = item.desc;
    if (pillarImg) pillarImg.setAttribute('src', item.img);
    if (pillarBullets) {
      while (pillarBullets.firstChild) {
        pillarBullets.removeChild(pillarBullets.firstChild);
      }
      item.bullets.forEach((b) => {
        const li = document.createElement('li');
        li.textContent = b;
        pillarBullets.appendChild(li);
      });
    }
    pillarTabs.forEach((btn, idx) => {
      btn.classList.toggle('is-active', idx === index);
    });
  }

  function applyLanguage(lang) {
    currentLang = lang === 'en' ? 'en' : 'zh';
    document.documentElement.setAttribute('lang', currentLang === 'en' ? 'en' : 'zh-CN');
    document.querySelectorAll('[data-zh][data-en]').forEach((el) => {
      const next = el.getAttribute(currentLang === 'en' ? 'data-en' : 'data-zh');
      if (next !== null) el.textContent = next;
    });
    if (themeBtn) {
      const theme = document.documentElement.getAttribute('data-theme') || 'dark';
      themeBtn.textContent =
        currentLang === 'en'
          ? theme === 'dark'
            ? 'Light Mode'
            : 'Dark Mode'
          : theme === 'dark'
          ? '浅色主题'
          : '深色主题';
    }
    renderPillar(currentPillar);
  }

  if (langBtn) {
    langBtn.addEventListener('click', () => {
      applyLanguage(currentLang === 'zh' ? 'en' : 'zh');
    });
  }

  if (themeBtn) {
    themeBtn.addEventListener('click', () => {
      const cur = document.documentElement.getAttribute('data-theme') || 'dark';
      const next = cur === 'dark' ? 'light' : 'dark';
      document.documentElement.setAttribute('data-theme', next);
      applyLanguage(currentLang);
    });
  }

  pillarTabs.forEach((btn) => {
    btn.addEventListener('click', () => {
      const idx = Number(btn.getAttribute('data-pillar') || '0');
      renderPillar(idx);
    });
  });

  document.querySelectorAll('.copy-btn').forEach((btn) => {
    btn.addEventListener('click', async () => {
      const targetId = btn.getAttribute('data-copy-target');
      const targetEl = targetId ? document.getElementById(targetId) : null;
      if (!targetEl) return;
      const text = targetEl.textContent || '';
      try {
        if (navigator.clipboard && navigator.clipboard.writeText) {
          await navigator.clipboard.writeText(text);
        }
        const orig = btn.textContent;
        btn.textContent = currentLang === 'en' ? 'Copied' : '已复制';
        setTimeout(() => {
          btn.textContent = orig;
        }, 1200);
      } catch {
        // ignore clipboard denial in non-HTTPS contexts
      }
    });
  });

  renderPillar(0);
})();
