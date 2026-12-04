import { RobotsFollow, RobotsIndex } from '@prisma/client';
import type { Page, SiteSettings } from '@prisma/client';
import { renderPageSections } from '../../components/cms/PageRenderer';
import { PageSectionInput, escapeHtml } from '../../components/cms/sections/sectionRenderers';
import { buildCdnAssetUrl } from '../cdn/cdn.station';

type PageRenderInput = {
  title?: string;
  page?: SeoPageInput;
  siteSettings?: SeoSiteSettingsInput | null;
  sections?: PageSectionInput[];
  pageId?: string;
  cdnUrl?: string;
};

type SeoPageInput = Pick<
  Page,
  | 'title'
  | 'seoTitle'
  | 'seoDescription'
  | 'canonicalPath'
  | 'ogTitle'
  | 'ogDescription'
  | 'ogImageUrl'
  | 'robotsIndex'
  | 'robotsFollow'
  | 'structuredDataJson'
>;

type SeoSiteSettingsInput = Pick<
  SiteSettings,
  | 'defaultSeoTitle'
  | 'defaultSeoDescription'
  | 'defaultOgImageUrl'
  | 'robotsIndex'
  | 'robotsFollow'
>;

type SeoMeta = {
  title?: string;
  description?: string;
  canonicalPath?: string;
  ogTitle?: string;
  ogDescription?: string;
  ogImageUrl?: string;
  robots?: string;
  structuredDataJson?: string | null;
};

const sanitizeStructuredDataJson = (structuredDataJson?: string | null) => {
  if (!structuredDataJson) {
    return null;
  }

  try {
    const parsed = JSON.parse(structuredDataJson);
    if (parsed === null || typeof parsed !== 'object') {
      return null;
    }
    return JSON.stringify(parsed)
      .replace(/</g, '\\u003c')
      .replace(/>/g, '\\u003e')
      .replace(/&/g, '\\u0026');
  } catch {
    return null;
  }
};

const buildRobotsMeta = ({
  robotsIndex,
  robotsFollow,
}: {
  robotsIndex?: RobotsIndex | null;
  robotsFollow?: RobotsFollow | null;
}) => {
  const tokens: string[] = [];
  if (robotsIndex) {
    tokens.push(robotsIndex === RobotsIndex.INDEX ? 'index' : 'noindex');
  }
  if (robotsFollow) {
    tokens.push(robotsFollow === RobotsFollow.FOLLOW ? 'follow' : 'nofollow');
  }
  return tokens.length ? tokens.join(', ') : undefined;
};

const sanitizeCdnUrl = (raw?: string): string => {
  if (!raw || typeof raw !== 'string') {
    return '';
  }
  const trimmed = raw.trim().replace(/\/+$/, '');
  if (!trimmed) {
    return '';
  }
  try {
    const parsed = new URL(trimmed);
    if (parsed.protocol === 'https:' || parsed.protocol === 'http:') {
      return trimmed;
    }
  } catch {
    return '';
  }
  return '';
};

export const buildSeoMeta = ({
  page,
  siteSettings,
  cdnUrl,
}: {
  page: SeoPageInput;
  siteSettings?: SeoSiteSettingsInput | null;
  cdnUrl?: string;
}): SeoMeta => {
  const baseTitle = page.seoTitle ?? siteSettings?.defaultSeoTitle ?? page.title ?? 'Preview';
  const description = page.seoDescription ?? siteSettings?.defaultSeoDescription ?? undefined;
  const ogTitle =
    page.ogTitle ?? page.seoTitle ?? siteSettings?.defaultSeoTitle ?? page.title ?? 'Preview';
  const ogDescription =
    page.ogDescription ?? page.seoDescription ?? siteSettings?.defaultSeoDescription ?? undefined;
  const rawOgImageUrl = page.ogImageUrl ?? siteSettings?.defaultOgImageUrl ?? undefined;
  const safeCdn = sanitizeCdnUrl(cdnUrl);
  const ogImageUrl = rawOgImageUrl && safeCdn ? buildCdnAssetUrl(rawOgImageUrl, safeCdn) : rawOgImageUrl;
  const robots = buildRobotsMeta({
    robotsIndex: page.robotsIndex ?? siteSettings?.robotsIndex,
    robotsFollow: page.robotsFollow ?? siteSettings?.robotsFollow,
  });

  return {
    title: baseTitle,
    description,
    canonicalPath: page.canonicalPath ?? undefined,
    ogTitle,
    ogDescription,
    ogImageUrl,
    robots,
    structuredDataJson: page.structuredDataJson,
  };
};

const renderSeoMeta = (meta: SeoMeta) => {
  const tags = [];

  if (meta.title) {
    tags.push(`<title>${escapeHtml(meta.title)}</title>`);
  }
  if (meta.description) {
    tags.push(`<meta name="description" content="${escapeHtml(meta.description)}" />`);
  }
  if (meta.robots) {
    tags.push(`<meta name="robots" content="${escapeHtml(meta.robots)}" />`);
  }
  if (meta.canonicalPath) {
    tags.push(`<link rel="canonical" href="${escapeHtml(meta.canonicalPath)}" />`);
  }
  if (meta.ogTitle) {
    tags.push(`<meta property="og:title" content="${escapeHtml(meta.ogTitle)}" />`);
  }
  if (meta.ogDescription) {
    tags.push(`<meta property="og:description" content="${escapeHtml(meta.ogDescription)}" />`);
  }
  if (meta.ogImageUrl) {
    tags.push(`<meta property="og:image" content="${escapeHtml(meta.ogImageUrl)}" />`);
  }
  const sanitizedStructuredData = sanitizeStructuredDataJson(meta.structuredDataJson);
  if (sanitizedStructuredData) {
    tags.push(`<script type="application/ld+json">${sanitizedStructuredData}</script>`);
  }

  return tags.join('\n    ');
};

export const renderPageDocument = ({
  title,
  page,
  siteSettings,
  sections,
  pageId,
  cdnUrl,
}: PageRenderInput) => {
  const safeCdnUrl = sanitizeCdnUrl(cdnUrl);
  const resolvedPage = page ?? ({
    title: title ?? 'Preview',
    seoTitle: null,
    seoDescription: null,
    canonicalPath: null,
    ogTitle: null,
    ogDescription: null,
    ogImageUrl: null,
    robotsIndex: RobotsIndex.INDEX,
    robotsFollow: RobotsFollow.FOLLOW,
    structuredDataJson: null,
  } as SeoPageInput);
  const seoMeta = buildSeoMeta({ page: resolvedPage, siteSettings, cdnUrl: safeCdnUrl });

  return `<!doctype html>
<html lang="fa" dir="rtl">
  <head>
    <meta charset="UTF-8" />
    <meta name="viewport" content="width=device-width, initial-scale=1" />
    ${safeCdnUrl ? `<meta name="playnest-cdn-url" content="${escapeHtml(safeCdnUrl)}" />` : ''}
    ${renderSeoMeta(seoMeta)}
    <style>
      body {
        margin: 0;
        font-family: "Inter", "Segoe UI", sans-serif;
        color: #111827;
        background: #f9fafb;
      }
      .page {
        max-width: 1100px;
        margin: 0 auto;
        padding: 32px 24px 64px;
      }
      .section {
        margin-bottom: 32px;
      }
      h2 {
        margin: 0 0 12px;
        font-size: 24px;
      }
      h3 {
        margin: 0 0 6px;
        font-size: 16px;
      }
      p {
        margin: 0 0 8px;
        color: #4b5563;
        line-height: 1.6;
      }
      .hero {
        position: relative;
        color: #ffffff;
        border-radius: 20px;
        padding: 64px 32px;
        background: #1f2937;
        background-size: cover;
        background-position: center;
        overflow: hidden;
      }
      .hero-overlay {
        position: absolute;
        inset: 0;
        background: rgba(15, 23, 42, 0.55);
      }
      .hero-content {
        position: relative;
        z-index: 1;
        max-width: 600px;
      }
      .hero-actions {
        display: flex;
        gap: 12px;
        flex-wrap: wrap;
        margin-top: 18px;
      }
      .btn {
        display: inline-flex;
        align-items: center;
        justify-content: center;
        padding: 10px 18px;
        border-radius: 999px;
        background: #ffffff;
        color: #111827;
        font-size: 14px;
        text-decoration: none;
        font-weight: 600;
      }
      .grid {
        display: grid;
        gap: 16px;
      }
      .grid.three {
        grid-template-columns: repeat(auto-fit, minmax(200px, 1fr));
      }
      .card-block {
        background: #ffffff;
        border-radius: 16px;
        padding: 16px;
        border: 1px solid #e5e7eb;
      }
      .pill-row {
        display: flex;
        flex-wrap: wrap;
        gap: 8px;
        margin-bottom: 16px;
      }
      .pill {
        padding: 6px 12px;
        border-radius: 999px;
        background: #eef2ff;
        color: #4338ca;
        font-size: 12px;
      }
      .image-card {
        height: 120px;
        background: #e5e7eb;
        border-radius: 12px;
        display: flex;
        align-items: center;
        justify-content: center;
        color: #6b7280;
      }
      .stack {
        display: flex;
        flex-direction: column;
        gap: 12px;
      }
      .cta {
        background: #111827;
        color: #ffffff;
        padding: 32px;
        border-radius: 20px;
      }
      .cta p {
        color: #d1d5db;
      }
      .cta .btn {
        background: #ffffff;
        color: #111827;
      }
      .map-card {
        border: 1px dashed #cbd5f5;
        padding: 16px;
        border-radius: 12px;
        background: #eef2ff;
      }
      /* Advertisement Slider Styles */
      .ad-slider-container {
        position: relative;
        overflow: hidden;
        border-radius: 16px;
        box-shadow: 0 4px 20px rgba(0, 0, 0, 0.08);
        background: #0f172a;
        margin-bottom: 32px;
        width: 100%;
        aspect-ratio: 16 / 6;
        min-height: 220px;
      }
      @media (max-width: 768px) {
        .ad-slider-container {
          aspect-ratio: 16 / 9;
        }
      }
      .ad-slides-wrapper {
        display: flex;
        height: 100%;
        transition: transform 0.5s ease-in-out;
      }
      .ad-slide {
        min-width: 100%;
        height: 100%;
        position: relative;
        display: flex;
        align-items: flex-end;
      }
      .ad-slide img {
        position: absolute;
        inset: 0;
        width: 100%;
        height: 100%;
        object-fit: cover;
      }
      .ad-slide-caption {
        position: relative;
        z-index: 2;
        width: 100%;
        background: linear-gradient(to top, rgba(0, 0, 0, 0.85) 0%, rgba(0, 0, 0, 0) 100%);
        padding: 32px 24px 20px;
        color: #ffffff;
      }
      .ad-slide-title {
        font-size: 20px;
        font-weight: 700;
        margin-bottom: 6px;
      }
      .ad-slide-desc {
        font-size: 14px;
        color: #e2e8f0;
        margin-bottom: 0;
      }
      .ad-slider-btn {
        position: absolute;
        top: 50%;
        transform: translateY(-50%);
        background: rgba(15, 23, 42, 0.6);
        color: #ffffff;
        border: none;
        width: 40px;
        height: 40px;
        border-radius: 50%;
        cursor: pointer;
        display: flex;
        align-items: center;
        justify-content: center;
        font-size: 18px;
        z-index: 10;
        transition: background 0.2s;
      }
      .ad-slider-btn:hover {
        background: rgba(15, 23, 42, 0.9);
      }
      .ad-slider-btn.prev { left: 16px; }
      .ad-slider-btn.next { right: 16px; }
      .ad-slider-dots {
        position: absolute;
        bottom: 12px;
        right: 24px;
        display: flex;
        gap: 8px;
        z-index: 10;
      }
      .ad-slider-dot {
        width: 10px;
        height: 10px;
        border-radius: 50%;
        background: rgba(255, 255, 255, 0.4);
        cursor: pointer;
        transition: background 0.2s, transform 0.2s;
      }
      .ad-slider-dot.active {
        background: #ffffff;
        transform: scale(1.2);
      }
    </style>
  </head>
  <body>
    <div class="page">
      <div id="playnest-ad-slider" class="ad-slider-container" style="display:none;">
        <div class="ad-slides-wrapper" id="ad-slides-wrapper"></div>
        <button class="ad-slider-btn prev" onclick="prevAdSlide()" aria-label="Previous slide">&#10094;</button>
        <button class="ad-slider-btn next" onclick="nextAdSlide()" aria-label="Next slide">&#10095;</button>
        <div class="ad-slider-dots" id="ad-slider-dots"></div>
      </div>
      <script>
        (function() {
          var cdnBaseUrl = ${safeCdnUrl ? JSON.stringify(safeCdnUrl).replace(/</g, '\\u003c') : '""'};
          if (cdnBaseUrl) {
            window.__PLAYNEST_CDN_URL__ = cdnBaseUrl;
          }

          var sliderElem = document.getElementById('playnest-ad-slider');
          var wrapper = document.getElementById('ad-slides-wrapper');
          var dotsElem = document.getElementById('ad-slider-dots');
          var currentIndex = 0;
          var slidesCount = 0;
          var autoPlayInterval = null;

          function safeAdUrl(raw) {
            if (typeof raw !== 'string') return '';
            var cleaned = '';
            for (var i = 0; i < raw.length; i++) {
              var code = raw.charCodeAt(i);
              if (code > 31 && code !== 127) cleaned += raw.charAt(i);
            }
            cleaned = cleaned.trim();
            if (!cleaned) return '';
            var lower = cleaned.toLowerCase();
            if ((cleaned.charAt(0) === '/' && cleaned.charAt(1) !== '/') ||
                lower.indexOf('https://') === 0 ||
                lower.indexOf('http://') === 0) {
              return cleaned;
            }
            return '';
          }

          function safeAdImageUrl(raw) {
            var safe = safeAdUrl(raw);
            if (!safe || !cdnBaseUrl) return safe;
            var lower = safe.toLowerCase();
            if (
              safe.charAt(0) === '/' &&
              safe.charAt(1) !== '/' &&
              lower.indexOf('..') === -1 &&
              lower.indexOf('/tickets/') === -1 &&
              lower.indexOf('/verification/') === -1 &&
              (lower.indexOf('/uploads/') === 0 ||
                lower.indexOf('/media/') === 0 ||
                lower.indexOf('/static/') === 0 ||
                lower.indexOf('/blog_media/') === 0)
            ) {
              return cdnBaseUrl + safe;
            }
            return safe;
          }

          function renderSlider(ads) {
            if (!ads || !ads.length) return;
            slidesCount = ads.length;
            wrapper.textContent = '';
            dotsElem.textContent = '';

            ads.forEach(function(ad, idx) {
              var slide = document.createElement('div');
              slide.className = 'ad-slide';
              var destUrl = safeAdUrl(ad.destinationUrl);
              if (destUrl) {
                slide.style.cursor = 'pointer';
                slide.addEventListener('click', function() {
                  window.open(destUrl, '_blank', 'noopener,noreferrer');
                });
              }

              var img = document.createElement('img');
              img.src = safeAdImageUrl(ad.bannerUrl) || 'https://picsum.photos/seed/adfallback/1200/450';
              img.alt = ad.title || '';
              img.addEventListener('error', function() {
                if (img.dataset.fallbackApplied) return;
                img.dataset.fallbackApplied = '1';
                img.src = 'https://picsum.photos/seed/adfallback/1200/450';
              });
              slide.appendChild(img);

              var caption = document.createElement('div');
              caption.className = 'ad-slide-caption';
              var titleEl = document.createElement('div');
              titleEl.className = 'ad-slide-title';
              titleEl.textContent = ad.title || '';
              caption.appendChild(titleEl);
              if (ad.description) {
                var descEl = document.createElement('p');
                descEl.className = 'ad-slide-desc';
                descEl.textContent = ad.description;
                caption.appendChild(descEl);
              }
              slide.appendChild(caption);
              wrapper.appendChild(slide);

              var dot = document.createElement('div');
              dot.className = 'ad-slider-dot' + (idx === 0 ? ' active' : '');
              dot.addEventListener('click', function() {
                goToAdSlide(idx);
              });
              dotsElem.appendChild(dot);
            });

            sliderElem.style.display = 'block';
            startAutoPlay();
          }

          window.goToAdSlide = function(index) {
            if (slidesCount <= 0) return;
            currentIndex = (index + slidesCount) % slidesCount;
            wrapper.style.transform = 'translateX(-' + (currentIndex * 100) + '%)';
            var dots = dotsElem.querySelectorAll('.ad-slider-dot');
            dots.forEach(function(d, i) {
              if (i === currentIndex) d.classList.add('active');
              else d.classList.remove('active');
            });
          };

          window.nextAdSlide = function() {
            goToAdSlide(currentIndex + 1);
            resetAutoPlay();
          };

          window.prevAdSlide = function() {
            goToAdSlide(currentIndex - 1);
            resetAutoPlay();
          };

          function startAutoPlay() {
            if (slidesCount > 1) {
              autoPlayInterval = setInterval(function() {
                goToAdSlide(currentIndex + 1);
              }, 5000);
            }
          }

          function resetAutoPlay() {
            if (autoPlayInterval) clearInterval(autoPlayInterval);
            startAutoPlay();
          }

          // Fetch active slider ads
          fetch('/api/v1/public/advertisements/slider')
            .then(function(res) { return res.json(); })
            .then(function(resData) {
              var ads = resData.data || [];
              renderSlider(ads);
            })
            .catch(function(e) { console.warn('Could not load slider ads:', e); });
        })();
      </script>
      ${renderPageSections(sections ?? [], pageId)}
    </div>
  </body>
</html>`;
};
