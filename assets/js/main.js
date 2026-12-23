/* elie2nd.log — theme toggle, code block copy button, table of contents */
(function () {
  'use strict';

  var root = document.documentElement;
  var themeToggle = document.getElementById('theme-toggle');

  /* ---------- Theme toggle ---------- */

  function updateThemeButton(theme) {
    if (!themeToggle) return;
    var label = theme === 'dark' ? '라이트 모드로 전환' : '다크 모드로 전환';
    themeToggle.setAttribute('aria-label', label);
    themeToggle.setAttribute('title', label);
  }

  updateThemeButton(root.getAttribute('data-theme') || 'light');

  if (themeToggle) {
    themeToggle.addEventListener('click', function () {
      var next = root.getAttribute('data-theme') === 'dark' ? 'light' : 'dark';
      root.setAttribute('data-theme', next);
      try {
        localStorage.setItem('theme', next);
      } catch (e) {
        /* ignore storage errors */
      }
      updateThemeButton(next);
    });
  }

  if (window.matchMedia) {
    var media = window.matchMedia('(prefers-color-scheme: dark)');
    var onSystemChange = function (event) {
      var saved = null;
      try {
        saved = localStorage.getItem('theme');
      } catch (e) {
        /* ignore */
      }
      if (saved === 'light' || saved === 'dark') return;
      var next = event.matches ? 'dark' : 'light';
      root.setAttribute('data-theme', next);
      updateThemeButton(next);
    };
    if (media.addEventListener) {
      media.addEventListener('change', onSystemChange);
    } else if (media.addListener) {
      media.addListener(onSystemChange);
    }
  }

  /* ---------- Code blocks: language label + copy button ---------- */

  var LANG_NAMES = {
    bash: 'Bash', sh: 'Shell', shell: 'Shell', zsh: 'Zsh', console: 'Shell',
    yaml: 'YAML', yml: 'YAML', json: 'JSON', jsonc: 'JSON',
    hcl: 'HCL', tf: 'Terraform', terraform: 'Terraform',
    js: 'JavaScript', javascript: 'JavaScript', ts: 'TypeScript', typescript: 'TypeScript',
    jsx: 'JSX', tsx: 'TSX', py: 'Python', python: 'Python',
    html: 'HTML', xml: 'XML', css: 'CSS', scss: 'SCSS', sass: 'Sass',
    md: 'Markdown', markdown: 'Markdown', sql: 'SQL', go: 'Go', golang: 'Go',
    java: 'Java', kotlin: 'Kotlin', ruby: 'Ruby', rb: 'Ruby', php: 'PHP',
    dockerfile: 'Dockerfile', docker: 'Dockerfile', ini: 'INI', toml: 'TOML',
    diff: 'Diff', patch: 'Diff', text: 'Text', plaintext: 'Text', txt: 'Text'
  };

  var COPY_ICON =
    '<svg viewBox="0 0 16 16" fill="none" stroke="currentColor" stroke-width="1.4" aria-hidden="true">' +
    '<rect x="5.5" y="5.5" width="8" height="8" rx="1.5"></rect>' +
    '<path d="M10.5 5.5V4A1.5 1.5 0 0 0 9 2.5H4A1.5 1.5 0 0 0 2.5 4v5A1.5 1.5 0 0 0 4 10.5h1.5"></path>' +
    '</svg>';

  function copyText(text, onDone) {
    if (navigator.clipboard && navigator.clipboard.writeText) {
      navigator.clipboard.writeText(text).then(onDone, function () {
        fallbackCopy(text, onDone);
      });
      return;
    }
    fallbackCopy(text, onDone);
  }

  function fallbackCopy(text, onDone) {
    var area = document.createElement('textarea');
    area.value = text;
    area.setAttribute('readonly', '');
    area.style.position = 'fixed';
    area.style.top = '-9999px';
    document.body.appendChild(area);
    area.select();
    try {
      document.execCommand('copy');
      onDone();
    } catch (e) {
      /* copy not supported */
    }
    document.body.removeChild(area);
  }

  function languageOf(block) {
    var match = /(?:^|\s)language-([\w+#.-]+)/.exec(block.className);
    return match ? match[1].toLowerCase() : '';
  }

  var codeBlocks = document.querySelectorAll('.post-content div.highlighter-rouge');
  Array.prototype.forEach.call(codeBlocks, function (block) {
    if (block.closest('.code-block-wrapper')) return;

    var wrapper = document.createElement('div');
    wrapper.className = 'code-block-wrapper';
    block.parentNode.insertBefore(wrapper, block);
    wrapper.appendChild(block);

    var header = document.createElement('div');
    header.className = 'code-block-header';

    var lang = languageOf(block);
    var langLabel = document.createElement('span');
    langLabel.className = 'code-lang';
    langLabel.textContent = LANG_NAMES[lang] || (lang ? lang.toUpperCase() : 'CODE');
    header.appendChild(langLabel);

    var button = document.createElement('button');
    button.type = 'button';
    button.className = 'copy-button';
    button.setAttribute('aria-label', '코드 복사');
    button.innerHTML = COPY_ICON + '<span>복사</span>';
    header.appendChild(button);

    wrapper.insertBefore(header, block);

    var codeEl = block.querySelector('pre code') || block.querySelector('code');
    var timer = null;

    button.addEventListener('click', function () {
      var text = codeEl ? codeEl.textContent || '' : '';
      copyText(text, function () {
        var label = button.querySelector('span');
        button.classList.add('is-copied');
        if (label) label.textContent = '복사됨';
        window.clearTimeout(timer);
        timer = window.setTimeout(function () {
          button.classList.remove('is-copied');
          if (label) label.textContent = '복사';
        }, 1800);
      });
    });
  });

  /* ---------- Table of contents (post pages) ---------- */

  var toc = document.getElementById('toc');
  var content = document.getElementById('post-content');

  if (toc && content) {
    var headings = content.querySelectorAll('h2, h3');
    if (headings.length >= 3) {
      var title = document.createElement('p');
      title.className = 'toc-title';
      title.textContent = '목차';

      var list = document.createElement('ul');
      var links = {};

      Array.prototype.forEach.call(headings, function (heading) {
        var id = heading.id;
        if (!id) {
          id = heading.textContent.trim().toLowerCase().replace(/[^\w\u00C0-\uFFFF-]+/g, '-').replace(/^-+|-+$/g, '');
          heading.id = id;
        }
        var item = document.createElement('li');
        item.className = 'toc-' + heading.tagName.toLowerCase();

        var link = document.createElement('a');
        link.href = '#' + id;
        link.textContent = heading.textContent;
        item.appendChild(link);
        list.appendChild(item);
        links[id] = link;
      });

      toc.appendChild(title);
      toc.appendChild(list);
      toc.hidden = false;

      if ('IntersectionObserver' in window) {
        var observer = new IntersectionObserver(function (entries) {
          entries.forEach(function (entry) {
            if (!entry.isIntersecting) return;
            Object.keys(links).forEach(function (key) {
              links[key].classList.remove('is-active');
            });
            var active = links[entry.target.id];
            if (active) active.classList.add('is-active');
          });
        }, { rootMargin: '-84px 0px -70% 0px', threshold: 0 });

        Array.prototype.forEach.call(headings, function (heading) {
          observer.observe(heading);
        });
      }
    }
  }
})();
