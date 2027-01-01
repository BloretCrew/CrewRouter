#!/usr/bin/env python3
"""由 console.html 与 admin.html 生成统一单壳 app.html 与 templates.js。

原 console.html / admin.html 保留给直接读取文件的静态测试或自建 mock server 使用；
生产与 demo 服务的 /console 与 /admin 路由统一发送 app.html。
"""
import json
import os
import re

from bs4 import BeautifulSoup

ROOT = os.path.dirname(os.path.dirname(os.path.abspath(__file__)))


def read(rel):
    with open(os.path.join(ROOT, rel), encoding='utf-8') as f:
        return f.read()


def is_stylesheet(link):
    return 'stylesheet' in (link.get('rel') or [])


console_html = read('public/pages/console.html')
admin_html = read('public/pages/admin.html')
c = BeautifulSoup(console_html, 'html.parser')
a = BeautifulSoup(admin_html, 'html.parser')


def body_scripts(soup):
    out = []
    seen = set()
    for s in soup.select('body script[src]'):
        if s.get('type') == 'module':
            continue
        u = s['src']
        p = u.split('?')[0]
        if p not in seen:
            seen.add(p)
            out.append(u)
    return out


cs, as_ = body_scripts(c), body_scripts(a)
c_paths = [u.split('?')[0] for u in cs]
a_paths = [u.split('?')[0] for u in as_]
ver_map = {}
for u in cs + as_:
    ver_map.setdefault(u.split('?')[0], u)
personal_all = [u.split('?')[0] for u in cs] + ['/js/provider-editor/logic.js', '/js/provider-editor/index.js']
team_all = [u.split('?')[0] for u in as_]

V = 'sessions-card-suites-intro-20270101b'


def with_v(u, keep_vendor=True):
    base = u.split('?')[0]
    if keep_vendor and base.startswith('/vendor/'):
        return u if '?' in u else f'{base}?v={V}'
    return f'{base}?v={V}'


# head 中的同步外部脚本（liquid-boot.js、console-startup.js）
head_scripts = []
for s in c.head.find_all('script', src=True):
    if 'defer' in s.attrs or s.get('type') == 'module':
        continue
    u = s['src']
    if u.split('?')[0] not in [x.split('?')[0] for x in head_scripts]:
        head_scripts.append(u)

# head defer 脚本（vendor 与 foundation）保持原顺序
head_defer = []
for s in c.head.find_all('script', src=True):
    if 'defer' not in s.attrs or s.get('type') == 'module':
        continue
    u = s['src']
    if u.split('?')[0] not in [x.split('?')[0] for x in head_defer]:
        head_defer.append(u)
# admin 独有 head defer（若有）
for s in a.head.find_all('script', src=True):
    if 'defer' not in s.attrs or s.get('type') == 'module':
        continue
    u = s['src']
    if u.split('?')[0] not in [x.split('?')[0] for x in head_defer]:
        head_defer.append(u)

head_meta_links = []
for el in c.head.find_all(['meta', 'link']):
    if el.name == 'link' and is_stylesheet(el):
        continue
    head_meta_links.append(str(el))

head_inlines = []
critical_style = ''
for st in c.head.find_all('style'):
    if st.get('id') == 'cr-critical-boot':
        critical_style = str(st)
for sc in c.head.find_all('script'):
    if not sc.get('src'):
        head_inlines.append(str(sc))

admin_extra_styles = [str(st) for st in a.head.find_all('style') if 'embedded-provider-manager' in st.get_text()]

css_c = [l['href'] for l in c.find_all('link', href=True) if is_stylesheet(l)]
css_a = [l['href'] for l in a.find_all('link', href=True) if is_stylesheet(l)]
set_a = {u.split('?')[0] for u in css_a}
set_c = {u.split('?')[0] for u in css_c}
# 共享 CSS 使用各自在 console 中的版本字符串（内容一致）
# 模型库页面骨架样式两端共用（选择器已泛化到 #modelLibraryPage 与 #adminModelLibraryPage）
FORCE_SHARED_CSS = {'/css/model-library-console.css'}
css_shared = []
for u in css_c:
    if u.split('?')[0] in set_a or u.split('?')[0] in FORCE_SHARED_CSS:
        css_shared.append(u)
css_personal = [u for u in css_c if u.split('?')[0] not in set_a and u.split('?')[0] not in FORCE_SHARED_CSS]
css_team = [u for u in css_a if u.split('?')[0] not in set_c and u.split('?')[0] not in FORCE_SHARED_CSS]


def extract_scope(soup):
    pages = [str(div) for div in soup.select('main.main-content > div.page')]
    modals = []
    for ch in soup.body.find_all(recursive=False):
        if ch.name in ('script', 'style'):
            continue
        cid = ch.get('id') or ''
        if ch.name == 'blora-dialog' or cid in ('adminLibraryManager', 'editProviderForm'):
            modals.append(str(ch))
    nav = soup.select_one('.sidebar-nav')
    topbar = soup.select_one('.mobile-topbar')
    bottom_tabs = soup.find(id='mobileBottomTabBar')
    return {
        'pagesHtml': '\n'.join(pages),
        'modalsHtml': '\n'.join(modals),
        'sidebarNavHtml': str(nav),
        'sidebarHeaderHtml': str(soup.select_one('.sidebar-header')),
        'sidebarFooterHtml': str(soup.select_one('.sidebar-footer')),
        'topbarHtml': str(topbar),
        'bottomTabsHtml': str(bottom_tabs),
        'mainChromeHtml': '\n'.join(
            str(ch) for ch in soup.select_one('main.main-content').find_all(recursive=False)
            if not (ch.name == 'div' and 'page' in (ch.get('class') or [])) and ch.name != 'script'
        ),
        'pageIds': [d.get('id') for d in soup.select('main.main-content > div.page')],
    }


templates = {'personal': extract_scope(c), 'team': extract_scope(a)}
templates['cssPersonal'] = [u.split('?')[0] for u in css_personal]
templates['cssTeam'] = [u.split('?')[0] for u in css_team]
templates['cssShared'] = [u.split('?')[0] for u in css_shared]
templates['cssGroupLinks'] = {
    'personal': [f'/css/shell-personal.min.css?v={V}'],
    'team': [f'/css/shell-team.min.css?v={V}'],
}
templates['headDeferScripts'] = [with_v(u) for u in head_defer]
templates['personalScripts'] = [with_v(p) for p in personal_all]
templates['teamScripts'] = [with_v(p) for p in team_all]

os.makedirs(os.path.join(ROOT, 'public/js/shell'), exist_ok=True)
with open(os.path.join(ROOT, 'public/js/shell/templates.js'), 'w', encoding='utf-8') as f:
    payload = json.dumps(templates, ensure_ascii=False).replace('</script', '<\\/script')
    f.write('/* 由 scripts/build-unified-shell.py 自动生成，请勿手改。 */\n')
    f.write('window.__CR_SHELL_TEMPLATES__ = ' + payload + ';\n')

link_by_path = {}
for link in list(c.find_all('link', href=True)) + list(a.find_all('link', href=True)):
    if not is_stylesheet(link):
        continue
    pth = link['href'].split('?')[0]
    if pth not in link_by_path:
        attrs = {k: v for k, v in link.attrs.items() if k not in ('href', 'rel')}
        link_by_path[pth] = attrs

def render_css_tag(u, group):
    pth = u.split('?')[0]
    attrs = link_by_path.get(pth, {})
    extra = ''.join(f' {k}="{v}"' for k, v in attrs.items())
    return f'  <link rel="stylesheet"{extra} data-cr-css-group="{group}" href="{with_v(u)}">'

css_shared_skin = [u for u in css_shared if 'data-crewrouter-skin' in link_by_path.get(u.split('?')[0], {})]
css_shared_plain = [u for u in css_shared if u not in css_shared_skin]
css_links = [f'  <link rel="stylesheet" data-cr-css-group="shared" href="/css/shell-shared.min.css?v={V}">']
css_links += [render_css_tag(u, 'shared') for u in css_shared_skin]
personal_css_tags = [f'  <link rel="stylesheet" data-cr-css-group="personal" href="/css/shell-personal.min.css?v={V}">']
team_css_tags = [f'  <link rel="stylesheet" data-cr-css-group="team" href="/css/shell-team.min.css?v={V}">']

head_defer_html = '\n'.join(f'  <script src="{with_v(u)}" defer></script>' for u in head_defer)
body_scripts_html = ''
app_container = BeautifulSoup(str(c.select_one('.app-container')), 'html.parser')
for div in app_container.select('main.main-content > div.page'):
    div.decompose()
for sc in app_container.find_all('script'):
    sc.decompose()
app_container.select_one('nav.sidebar-nav').clear()

# liquid-boot 与 console-startup 原在 head 中同步执行（liquid-boot 在 critical style 前，console-startup 在后）
liquid_boot_tag = next((f'  <script src="{u}"></script>' for u in head_scripts if 'liquid-boot' in u), '')
console_startup_tag = next((f'  <script src="{u}"></script>' for u in head_scripts if 'console-startup' in u), '')
# head_inlines 中第一段是主题 color-scheme 内联，第二段是 theme class 内联（原在 liquid-glass 等 defer 脚本之后，defer 前）
# 放在 critical_style 前即可

import json as _json
css_scope_script = '''  <script>
    (function () {
      var scope = 'personal';
      try {
        var p = location.pathname || '', q = new URLSearchParams(location.search), h = location.hash || '';
        if (q.has('adminSettings')) scope = 'team';
        else if (q.has('settings')) scope = 'personal';
        else {
          var raw = h.replace(/^#/, '').split('/')[0];
          var teamPages = /^(adminDashboard|adminStats|adminModelLibrary|adminUsers|adminPolicies|adminModels|adminProviders|adminSettings|adminTeams|adminUserGroups|adminGateway|adminErrorLogs|adminAuditLogs|adminPrompts|adminPlugins)$/;
          if (raw && teamPages.test(raw)) scope = 'team';
          else if (!raw && p.indexOf('/admin') === 0) scope = 'team';
        }
      } catch (e) {}
      window.__CR_INITIAL_SCOPE__ = scope;
      var groupCss = { personal: %s, team: %s };
      document.write((groupCss[scope] || []).join(''));
    }());
  </script>''' % (_json.dumps(personal_css_tags, ensure_ascii=False).replace('</script', '<\\/script'),
                  _json.dumps(team_css_tags, ensure_ascii=False).replace('</script', '<\\/script'))

doc = f'''<!DOCTYPE html>
<html lang="zh-CN" data-console-boot="loading">
<head>
  {chr(10).join('  ' + s for s in head_meta_links)}
  <title data-i18n="控制台 - CrewRouter">控制台 - CrewRouter</title>
{liquid_boot_tag}
{chr(10).join('  ' + s for s in head_inlines)}
  {critical_style}
{console_startup_tag}
  <script src="/js/shell/templates.js?v={V}"></script>
{chr(10).join(css_links)}
{css_scope_script}
  {chr(10).join(admin_extra_styles)}
</head>
<body class="blora-page">
  <div class="cr-console-loading" role="status" aria-live="polite" aria-label="正在加载控制台…">
    <span class="cr-console-loading__bar" aria-hidden="true"></span>
  </div>
  <a class="cr-console-loading__retry" href="" data-i18n="刷新重试">刷新重试</a>
  <div id="crScopeTopbarSlot"></div>
  <blora-drawer id="mobileSidebarDrawer" class="mobile-sidebar-drawer lg-scope" position="left" title="主导航" data-i18n-title="主导航">
    <div class="mobile-sidebar-drawer-content"></div>
  </blora-drawer>
  {str(app_container)}
  <div id="crScopeModals"></div>
  <script src="/js/shell/bundles.js?v={V}"></script>
  <script src="/js/shell/early.js?v={V}"></script>
  <script type="module" src="/js/model-trace.js?v={V}"></script>
  <script>
    (function () {{
      function apply() {{ if (window.I18N) I18N.applyDom(); }}
      if (document.readyState === 'loading') document.addEventListener('DOMContentLoaded', apply);
      else apply();
      document.addEventListener('i18n:ready', apply);
      var el = document.getElementById('langToggle');
      if (el && window.I18N) {{
        el.setAttribute('value', I18N.current());
        el.addEventListener('change', function () {{ I18N.load(el.getAttribute('value')); }});
      }}
    }}());
  </script>
</body>
</html>
'''

with open(os.path.join(ROOT, 'public/pages/app.html'), 'w', encoding='utf-8') as f:
    f.write(doc)

print(
    f'Generated app.html ({len(doc)//1024} KB): scripts personal={len(personal_all)} team={len(team_all)}, '
    f'css shared={len(css_shared)} personal={len(css_personal)} team={len(css_team)}'
)

import subprocess
css_env = dict(os.environ)
css_env['CR_CSS_GROUPS'] = json.dumps({
    'shared': [u.split('?')[0] for u in css_shared_plain],
    'personal': [u.split('?')[0] for u in css_personal],
    'team': [u.split('?')[0] for u in css_team],
})
subprocess.run(['node', os.path.join(ROOT, 'scripts/build-shell-bundles.js')], check=True, env=css_env)
