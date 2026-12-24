// Theme Manager - Crant AI Studio
// Handles light/dark/system mode switching with localStorage persistence
class ThemeManager {
  constructor() {
    this.theme = localStorage.getItem('theme') || 'system';
    this._mediaQuery = window.matchMedia('(prefers-color-scheme: dark)');
    this.init();
  }

  get resolvedTheme() {
    if (this.theme === 'system') {
      return this._mediaQuery.matches ? 'dark' : 'light';
    }
    return this.theme;
  }

  init() {
    this.applyTheme();
    this.bindEvents();
    this.initSystemListener();
    // Theme button labels are rendered with t(); refresh them when the
    // catalog arrives or the language changes.
    document.addEventListener('i18n:ready', () => this.updateIcons());
  }

  initSystemListener() {
    this._mediaQuery.addEventListener('change', () => {
      if (this.theme === 'system') {
        this.applyTheme();
      }
    });
  }

  applyTheme() {
    const resolved = this.resolvedTheme;
    const root = document.documentElement;
    root.classList.remove('light', 'dark');
    root.classList.add(resolved);
    root.style.colorScheme = resolved;
    root.setAttribute('data-blora-color-scheme', resolved);
    root.dataset.theme = resolved;
    this.updateIcons();
    this.updateSFIcons();
  }

  updateIcons() {
    // 三态互斥显示：跟随系统只用电脑图标，避免与太阳/月亮叠在一起
    const t = text => window.I18N?.t(text) ?? text;
    const mode = this.theme; // light | dark | system
    document.querySelectorAll('.icon-sun').forEach(icon => {
      icon.style.display = mode === 'light' ? 'block' : 'none';
    });
    document.querySelectorAll('.icon-moon').forEach(icon => {
      icon.style.display = mode === 'dark' ? 'block' : 'none';
    });
    document.querySelectorAll('.icon-system').forEach(icon => {
      icon.style.display = mode === 'system' ? 'block' : 'none';
    });
    // 更新按钮 title，便于辨识当前模式
    const titles = {
      light: t('当前：浅色 · 点击切换深色'),
      dark: t('当前：深色 · 点击跟随系统'),
      system: t('当前：跟随系统 · 点击切换浅色')
    };
    const title = titles[mode] || t('切换主题');
    document.querySelectorAll('#themeToggle, #themeToggleMobile').forEach(btn => {
      btn.setAttribute('title', title);
      btn.setAttribute('aria-label', title);
    });
  }

  updateSFIcons() {
    // Fluent icons use currentColor; no per-theme URL rewriting is needed.
  }

  toggle() {
    // 三态循环: light → dark → system → light
    if (this.theme === 'light') {
      this.theme = 'dark';
    } else if (this.theme === 'dark') {
      this.theme = 'system';
    } else {
      this.theme = 'light';
    }
    localStorage.setItem('theme', this.theme);
    this.applyTheme();
  }

  bindEvents() {
    if (this._toggleEventsBound) return;
    this._toggleEventsBound = true;
    document.addEventListener('click', (event) => {
      const btn = event.target?.closest?.('#themeToggle');
      if (btn) this.toggle();
    });
  }
}

// Helper: create SF icon img element
function sfIcon(name, size, className) {
  return window.FluentIcons ? FluentIcons.sf(name, size, className) : '';
}

// Initialize theme manager
if (document.readyState === 'loading') {
  document.addEventListener('DOMContentLoaded', () => {
    window.themeManager = new ThemeManager();
  });
} else {
  window.themeManager = new ThemeManager();
}
