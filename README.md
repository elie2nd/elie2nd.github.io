# elie2nd.github.io

[elie2nd](https://github.com/elie2nd)의 기술 블로그 소스입니다. Jekyll + GitHub Pages로 빌드되며, `main` 브랜치 루트가 그대로 배포됩니다.

- 사이트: https://elie2nd.github.io/

## 구조

```
_config.yml                 사이트 설정 (Jekyll, kramdown, 플러그인)
_layouts/                   default · home · post · page 레이아웃
_includes/                  head · header · footer · post-card 조각
assets/css/main.css         전체 스타일 (라이트/다크 테마, 코드 강조)
assets/js/main.js           테마 토글, 코드 복사 버튼, 목차 생성
_posts/                     글 (파일명: YYYY-MM-DD-slug.md)
index.html                  홈 (글 목록)
categories.html             카테고리 · 태그 모아보기 (/categories/)
about.md                    소개 (/about/)
privacy.md                  개인정보처리방침 (/privacy/)
robots.txt                  크롤링 안내 + sitemap 위치
```

## 새 글 올리기

1. `_posts/`에 `YYYY-MM-DD-영문-slug.md` 파일을 만듭니다.
2. 아래 front matter를 붙이고 본문을 Markdown으로 씁니다.

   ```yaml
   ---
   layout: post
   title: "글 제목"
   date: 2026-12-23 09:00:00 +0900
   categories: [AWS, Security]
   tags: [AWS, IAM]
   description: "글 목록과 검색 결과에 보일 한두 문장 요약"
   ---
   ```

3. `main` 브랜치에 push하면 GitHub Pages가 자동으로 다시 빌드합니다. (보통 1분 안에 반영)

### 참고

- 글 안에 Liquid 문법과 겹치는 문자열(`{{ ... }}`, `{% ... %}`)이 코드 예시로 들어가면 코드 블록 바깥을 `{% raw %}` / `{% endraw %}`로 감쌉니다.
- 이미지는 `assets/img/`에 두고 `![설명](/assets/img/파일명.png)`처럼 참조합니다.
- 개인 연락처·이메일 등 공개하고 싶지 않은 정보는 저장소에 넣지 않습니다.

## 로컬 미리보기

```bash
gem install github-pages   # 또는 jekyll jekyll-feed jekyll-sitemap jekyll-seo-tag
jekyll serve
```
