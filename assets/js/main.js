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

  /* ---------- Image lightbox (click to zoom) ---------- */

  var ZOOM_ICON =
    '<svg viewBox="0 0 16 16" fill="none" stroke="currentColor" stroke-width="1.5" stroke-linecap="round" aria-hidden="true">' +
    '<circle cx="7" cy="7" r="4.5"></circle>' +
    '<path d="M10.5 10.5 14 14M7 4.8v4.4M4.8 7h4.4"></path>' +
    '</svg>';

  var lightbox = null;
  var lightboxImg = null;
  var lightboxStage = null;
  var lightboxToggle = null;
  var lightboxClose = null;
  var lightboxOpenLink = null;
  var lightboxTrigger = null;
  var lightboxIsOriginal = false;
  var lightboxDragState = null;
  var lightboxDragMoved = false;
  var savedBodyOverflow = null;
  var savedBodyPaddingRight = null;

  function lockBodyScroll() {
    savedBodyOverflow = document.body.style.overflow;
    savedBodyPaddingRight = document.body.style.paddingRight;
    var scrollbar = window.innerWidth - document.documentElement.clientWidth;
    if (scrollbar > 0) document.body.style.paddingRight = scrollbar + 'px';
    document.body.style.overflow = 'hidden';
  }

  function unlockBodyScroll() {
    document.body.style.overflow = savedBodyOverflow || '';
    document.body.style.paddingRight = savedBodyPaddingRight || '';
    savedBodyOverflow = null;
    savedBodyPaddingRight = null;
  }

  function setLightboxMode(mode) {
    var original = mode === 'original';
    lightboxIsOriginal = original;
    if (!lightbox) return;
    lightbox.classList.toggle('is-original', original);
    lightboxToggle.textContent = original ? '화면 맞춤' : '원본 크기';
    lightboxToggle.setAttribute('aria-pressed', original ? 'true' : 'false');
    lightboxToggle.setAttribute('aria-label', original ? '화면 맞춤 보기로 전환' : '원본 크기로 보기');
    if (original) {
      window.requestAnimationFrame(function () {
        if (!lightboxIsOriginal || !lightboxStage) return;
        lightboxStage.scrollLeft = Math.max(0, Math.round((lightboxStage.scrollWidth - lightboxStage.clientWidth) / 2));
        lightboxStage.scrollTop = 0;
      });
    } else {
      lightboxStage.scrollLeft = 0;
      lightboxStage.scrollTop = 0;
    }
  }

  function closeLightbox() {
    if (!lightbox || lightbox.hidden) return;
    lightbox.hidden = true;
    lightbox.classList.remove('is-original');
    lightboxIsOriginal = false;
    lightboxStage.scrollLeft = 0;
    lightboxStage.scrollTop = 0;
    unlockBodyScroll();
    var trigger = lightboxTrigger;
    lightboxTrigger = null;
    if (trigger && typeof trigger.focus === 'function') {
      try {
        trigger.focus({ preventScroll: true });
      } catch (e) {
        trigger.focus();
      }
    }
  }

  function openLightbox(sourceImg, trigger) {
    createLightbox();
    var src = sourceImg.currentSrc || sourceImg.src;
    var alt = (sourceImg.getAttribute('alt') || '').trim();
    lightboxImg.src = src;
    lightboxImg.alt = alt;
    lightboxOpenLink.href = src;
    lightboxTrigger = trigger || null;
    setLightboxMode('fit');
    lockBodyScroll();
    lightbox.hidden = false;
    try {
      lightboxClose.focus({ preventScroll: true });
    } catch (e) {
      lightboxClose.focus();
    }
  }

  function createLightbox() {
    if (lightbox) return;

    lightbox = document.createElement('div');
    lightbox.className = 'lightbox';
    lightbox.id = 'image-lightbox';
    lightbox.hidden = true;
    lightbox.setAttribute('role', 'dialog');
    lightbox.setAttribute('aria-modal', 'true');
    lightbox.setAttribute('aria-label', '이미지 크게 보기');

    var toolbar = document.createElement('div');
    toolbar.className = 'lightbox-toolbar';

    lightboxToggle = document.createElement('button');
    lightboxToggle.type = 'button';
    lightboxToggle.className = 'lightbox-btn lightbox-toggle';
    lightboxToggle.textContent = '원본 크기';
    lightboxToggle.setAttribute('aria-pressed', 'false');
    lightboxToggle.setAttribute('aria-label', '원본 크기로 보기');

    lightboxOpenLink = document.createElement('a');
    lightboxOpenLink.className = 'lightbox-btn lightbox-original-link';
    lightboxOpenLink.target = '_blank';
    lightboxOpenLink.rel = 'noopener noreferrer';
    lightboxOpenLink.textContent = '원본 열기';

    lightboxClose = document.createElement('button');
    lightboxClose.type = 'button';
    lightboxClose.className = 'lightbox-btn lightbox-close';
    lightboxClose.setAttribute('aria-label', '닫기');
    lightboxClose.innerHTML = '&times;';

    toolbar.appendChild(lightboxToggle);
    toolbar.appendChild(lightboxOpenLink);
    toolbar.appendChild(lightboxClose);

    lightboxStage = document.createElement('div');
    lightboxStage.className = 'lightbox-stage';

    lightboxImg = document.createElement('img');
    lightboxImg.className = 'lightbox-img';
    lightboxImg.alt = '';
    lightboxImg.draggable = false;
    lightboxImg.addEventListener('click', function () {
      if (lightboxDragMoved) {
        lightboxDragMoved = false;
        return;
      }
      if (!lightboxIsOriginal) setLightboxMode('original');
    });
    lightboxStage.appendChild(lightboxImg);

    lightbox.appendChild(toolbar);
    lightbox.appendChild(lightboxStage);
    document.body.appendChild(lightbox);

    lightboxToggle.addEventListener('click', function () {
      setLightboxMode(lightboxIsOriginal ? 'fit' : 'original');
    });
    lightboxClose.addEventListener('click', closeLightbox);

    lightbox.addEventListener('click', function (event) {
      if (event.target !== lightbox && event.target !== lightboxStage) return;
      if (lightboxDragMoved) {
        lightboxDragMoved = false;
        return;
      }
      closeLightbox();
    });

    document.addEventListener('keydown', function (event) {
      if (!lightbox || lightbox.hidden) return;
      if (event.key === 'Escape' || event.key === 'Esc') {
        event.preventDefault();
        closeLightbox();
      }
    });

    /* Mouse drag to pan while viewing the original size */
    lightboxStage.addEventListener('pointerdown', function (event) {
      if (!lightboxIsOriginal) return;
      if (event.target !== lightboxImg) return;
      if (event.pointerType && event.pointerType !== 'mouse') return;
      if (event.button !== 0) return;
      lightboxDragState = {
        startX: event.clientX,
        startY: event.clientY,
        left: lightboxStage.scrollLeft,
        top: lightboxStage.scrollTop,
        moved: false
      };
      lightboxStage.classList.add('is-dragging');
    });

    window.addEventListener('pointermove', function (event) {
      if (!lightboxDragState) return;
      var dx = event.clientX - lightboxDragState.startX;
      var dy = event.clientY - lightboxDragState.startY;
      if (!lightboxDragState.moved && (Math.abs(dx) > 3 || Math.abs(dy) > 3)) {
        lightboxDragState.moved = true;
      }
      lightboxStage.scrollLeft = lightboxDragState.left - dx;
      lightboxStage.scrollTop = lightboxDragState.top - dy;
      event.preventDefault();
    });

    window.addEventListener('pointerup', function () {
      if (!lightboxDragState) return;
      var moved = lightboxDragState.moved;
      lightboxDragState = null;
      lightboxStage.classList.remove('is-dragging');
      if (moved) {
        lightboxDragMoved = true;
        window.setTimeout(function () {
          lightboxDragMoved = false;
        }, 60);
      }
    });
  }

  function enhancePostImages() {
    if (!content) return;
    var images = content.querySelectorAll('img');
    Array.prototype.forEach.call(images, function (img) {
      if (img.closest('.img-zoom') || img.closest('.lightbox')) return;
      var src = img.getAttribute('src');
      if (!src) return;

      var alt = (img.getAttribute('alt') || '').trim();
      var figure = document.createElement('figure');
      figure.className = 'img-zoom';

      var parent = img.parentNode;
      var paragraph =
        parent && parent.tagName === 'P' && parent.children.length === 1 && !parent.textContent.trim()
          ? parent
          : null;
      var link = img.closest('a');
      var trigger;

      if (link) {
        trigger = link;
        link.addEventListener('click', function (event) {
          event.preventDefault();
          openLightbox(img, link);
        });
      } else {
        trigger = document.createElement('button');
        trigger.type = 'button';
        trigger.className = 'img-zoom-button';
        trigger.setAttribute('aria-label', (alt ? alt + ' — ' : '') + '크게 보기');
        trigger.addEventListener('click', function () {
          openLightbox(img, trigger);
        });
      }

      var anchor = paragraph || img;
      anchor.parentNode.insertBefore(figure, anchor);
      if (paragraph) paragraph.parentNode.removeChild(paragraph);

      if (!link) {
        trigger.appendChild(img);
      }
      figure.appendChild(trigger);

      var caption = document.createElement('figcaption');
      caption.className = 'img-zoom-caption';
      if (alt) {
        var captionText = document.createElement('span');
        captionText.className = 'img-zoom-alt';
        captionText.textContent = alt;
        caption.appendChild(captionText);
      }
      var hint = document.createElement('span');
      hint.className = 'img-zoom-hint';
      hint.innerHTML = ZOOM_ICON + '<span>클릭하면 크게 볼 수 있어요</span>';
      caption.appendChild(hint);
      figure.appendChild(caption);
    });
  }

  enhancePostImages();
})();
