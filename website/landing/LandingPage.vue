<script setup>
/**
 * 落地页正文。
 *
 * 顶部导航由 VitePress 默认主题提供，这里接管从导航栏到页脚之间的全部内容。
 * 文案按语言取 content.js 里的一套，中英文共用同一套版式。
 *
 * 版面按「一屏一段」组织：首屏是产品窗口，其次支持的应用、两种装法、本地网关、
 * 数据隐私，最后是下载入口与页脚。所有图标都是本地 SVG，由 AgentIcon 统一托底。
 */
import { computed } from 'vue'
import { useData, withBase } from 'vitepress'
import AppWindow from './components/AppWindow.vue'
import GatewayFlow from './components/GatewayFlow.vue'
import GlyphIcon from './components/GlyphIcon.vue'
import AgentIcon from './components/AgentIcon.vue'
import AvatarLink from './components/AvatarLink.vue'
import { agents, landingContent } from './content.js'

const { lang } = useData()
const content = computed(() => landingContent(lang.value))
// 截图里是中文 UI：中文页用真截图，英文页暂时保留本地化 HTML 预览。
const isEnglish = computed(() => String(lang.value || '').startsWith('en'))
const asset = (path) => withBase('/' + path)
const shot = (name, ext = 'png') => asset(`shots/${name}.zh.${ext}`)
const docsHref = computed(() => withBase(content.value.agentsFooter.href))

const caps = ['mcp', 'skill', 'plugin', 'usage']
const capNames = (agent) => {
  const labels = content.value.capabilityLabels
  const on = caps.filter((k) => agent[k]).map((k) => labels[k])
  return [labels.config, ...on].join(' · ')
}
const connectorIcons = { 'Claude Code': 'icons/icon-claude.svg', Codex: 'icons/icon-codex.svg', Cline: 'icons/icon-cline.svg' }
</script>

<template>
  <div class="ad-landing">
    <main id="top">
    <!-- 01 · 首屏 -->
    <section class="ad-hero" aria-labelledby="ad-hero-title">
      <div class="ad-wrap wrap">
        <div class="ad-hero__grid hero-text">
        <div class="ad-hero__copy">
          <p class="ad-eyebrow">{{ content.hero.eyebrow }}</p>
          <h1 id="ad-hero-title" class="ad-hero__title">
            <span v-for="line in content.hero.titleLines" :key="line" class="ad-hero__line">{{ line }}</span>
          </h1>
          <p class="ad-hero__lead">{{ content.hero.lead }}</p>

          <div class="ad-actions">
            <a class="ad-btn ad-btn--primary" :href="content.hero.primary.href" target="_blank" rel="noreferrer">
              <GlyphIcon name="download" :size="17" />
              <span>{{ content.hero.primary.label }}</span>
            </a>
            <a class="ad-btn ad-btn--ghost" :href="withBase(content.hero.secondary.href)">
              <GlyphIcon name="book" :size="17" />
              <span>{{ content.hero.secondary.label }}</span>
            </a>
          </div>

          <ul class="ad-hero__facts">
            <li v-for="fact in content.hero.facts" :key="fact">{{ fact }}</li>
          </ul>
        </div>

        <div class="ad-hero__art">
          <AppWindow v-if="isEnglish" :app="content.app" />
          <picture v-else class="ad-hero__shot">
            <source :srcset="shot('hero-shared-config', 'webp')" type="image/webp" />
            <img
              :src="shot('hero-shared-config')"
              width="2032"
              height="1632"
              alt="AgentDeck 桌面版通用配置：左侧应用列表、顶部页签和供应商模型列表"
              fetchpriority="high"
              decoding="async"
            />
          </picture>
        </div>
        </div>
      </div>
    </section>

    <!-- 02 · 支持的应用 -->
    <section id="agents" class="ad-sec" aria-labelledby="ad-agents-title">
      <div class="ad-wrap wrap">
        <header class="ad-head">
          <p class="ad-eyebrow">{{ content.sections.agents.eyebrow }}</p>
          <h2 id="ad-agents-title" class="ad-head__title">{{ content.sections.agents.title }}</h2>
          <p class="ad-head__lead">{{ content.sections.agents.lead }}</p>
        </header>

        <ul class="ad-agents">
          <li v-for="agent in agents" :key="agent.id">
            <a
              class="ad-agent"
              :href="docsHref"
              :aria-label="`${agent.name}: ${capNames(agent)}`"
            >
              <AgentIcon
                class="ad-agent__icon"
                :src="asset(agent.icon)"
                :scale="agent.scale || 1"
                :alt="agent.name"
              />
              <span class="ad-agent__name">{{ agent.name }}</span>
              <span class="ad-agent__caps" aria-hidden="true">
                <i v-for="k in caps" :key="k" :class="{ 'is-on': agent[k] }" />
              </span>
            </a>
          </li>
        </ul>

        <div class="ad-legend">
          <span class="ad-legend__label">{{ content.sections.agents.legend }}</span>
          <span class="ad-legend__note">{{ content.sections.agents.legendNote }}</span>
        </div>

        <p class="ad-more">
          <a :href="docsHref">
            {{ content.agentsFooter.label }}
            <GlyphIcon name="arrow" :size="15" />
          </a>
        </p>
      </div>
    </section>

    <!-- 03 · 两种装法 -->
    <section id="install" class="ad-sec ad-sec--surface" aria-labelledby="ad-shapes-title">
      <div class="ad-wrap wrap">
        <header class="ad-head">
          <p class="ad-eyebrow">{{ content.sections.shapes.eyebrow }}</p>
          <h2 id="ad-shapes-title" class="ad-head__title">{{ content.sections.shapes.title }}</h2>
          <p class="ad-head__lead">{{ content.sections.shapes.lead }}</p>
        </header>

        <div class="ad-shapes">
          <article v-for="shape in content.shapes" :key="shape.id" class="ad-shape">
            <template v-if="isEnglish">
              <div v-if="shape.id === 'utools'" class="ad-art" role="img" aria-label="AgentDeck panel opened from a uTools keyword">
                <div class="ad-palette">
                  <span class="ad-palette__brand">
                    <img :src="asset(content.brand.logo)" alt="" width="18" height="18" loading="lazy" decoding="async" />
                    AgentDeck
                  </span>
                  <span class="ad-palette__query">Switch config</span>
                  <span class="ad-palette__key" aria-hidden="true">↵</span>
                </div>
                <div class="ad-palette__rows" aria-hidden="true">
                  <span class="is-active">Claude Code</span>
                  <span>Codex</span>
                  <span>Cline</span>
                </div>
              </div>
              <div v-else class="ad-art" role="img" aria-label="Desktop app window and tray panel">
                <div class="ad-miniwin">
                  <span class="ad-miniwin__bar" aria-hidden="true"><i /><i /><i /></span>
                  <span class="ad-miniwin__rows" aria-hidden="true"><i /><i /><i /></span>
                </div>
                <div class="ad-tray">
                  <img :src="asset(content.brand.logo)" alt="" width="16" height="16" loading="lazy" decoding="async" />
                  <span>AgentDeck</span>
                </div>
              </div>
            </template>
            <template v-else>
              <div v-if="shape.id === 'utools'" class="ad-art ad-art--shot">
                <picture class="ad-shot">
                  <source :srcset="shot('utools-shared-config', 'webp')" type="image/webp" />
                  <img
                    :src="shot('utools-shared-config')"
                    width="1632"
                    height="1232"
                    alt="uTools 中打开的 AgentDeck 通用配置面板"
                    loading="lazy"
                    decoding="async"
                  />
                </picture>
              </div>
              <div v-else class="ad-art ad-art--shot">
                <picture class="ad-shot">
                  <source :srcset="shot('tray-gateway', 'webp')" type="image/webp" />
                  <img
                    :src="shot('tray-gateway')"
                    width="832"
                    height="980"
                    alt="AgentDeck 桌面版托盘面板：网关运行状态和本月调用统计"
                    loading="lazy"
                    decoding="async"
                  />
                </picture>
              </div>
            </template>

            <header class="ad-shape__head">
              <h3 class="ad-shape__title">{{ shape.name }}</h3>
              <p class="ad-shape__badge">{{ shape.badge }}</p>
            </header>
            <p class="ad-shape__desc">{{ shape.desc }}</p>
            <dl class="ad-specs">
              <div v-for="spec in shape.specs" :key="spec.k" class="ad-specs__row">
                <dt>{{ spec.k }}</dt>
                <dd>{{ spec.v }}</dd>
              </div>
            </dl>
            <p class="ad-shape__fit">{{ shape.fit }}</p>
          </article>
        </div>

        <p class="ad-more">
          <a :href="withBase(content.shapesFooter.href)">
            {{ content.shapesFooter.label }}
            <GlyphIcon name="arrow" :size="15" />
          </a>
        </p>
      </div>
    </section>

    <!-- 04 · 本地网关 -->
    <section id="gateway" class="ad-sec ad-sec--dark" aria-labelledby="ad-gateway-title">
      <div class="ad-wrap wrap ad-gateway">
        <div class="ad-gateway__top">
          <div class="ad-gateway__copy">
            <p class="ad-eyebrow">{{ content.sections.gateway.eyebrow }}</p>
            <h2 id="ad-gateway-title" class="ad-head__title">{{ content.sections.gateway.title }}</h2>
            <p class="ad-gateway__lead">{{ content.sections.gateway.lead }}</p>
            <ul class="ad-gateway__list">
              <li v-for="line in content.sections.gateway.bullets" :key="line">{{ line }}</li>
            </ul>
          </div>

          <div class="ad-gateway__art">
            <GatewayFlow :diagram="content.sections.gateway.diagram" :icons="connectorIcons" />
          </div>
        </div>

        <ol class="ad-life">
          <li v-for="step in content.sections.gateway.steps" :key="step.n" class="ad-life__item">
            <span class="ad-life__n">{{ step.n }}</span>
            <p class="ad-life__title">{{ step.title }}</p>
            <p class="ad-life__desc">{{ step.desc }}</p>
          </li>
        </ol>

        <p class="ad-more ad-gateway__more">
          <a :href="withBase(content.sections.gateway.link.href)">
            {{ content.sections.gateway.link.label }}
            <GlyphIcon name="arrow" :size="15" />
          </a>
        </p>
      </div>
    </section>

    <!-- 05 · 数据与隐私 -->
    <section id="privacy" class="ad-sec" aria-labelledby="ad-privacy-title">
      <div class="ad-wrap wrap ad-privacy">
        <div class="ad-privacy__head">
          <div>
            <p class="ad-eyebrow">{{ content.sections.privacy.eyebrow }}</p>
            <h2 id="ad-privacy-title" class="ad-head__title">{{ content.sections.privacy.title }}</h2>
            <p class="ad-head__lead">{{ content.sections.privacy.lead }}</p>
          </div>
          <p class="ad-path">{{ content.sections.privacy.path }}</p>
        </div>

        <div class="ad-files" role="img" aria-label="数据目录：一个文档一个 JSON 文件，密钥单独加密保存">
          <div class="ad-files__bar" aria-hidden="true">
            <code>~/.agentdeck/db/</code>
            <span class="ad-files__lock">AES-256</span>
          </div>
          <ul class="ad-files__list">
            <li v-for="file in content.sections.privacy.files" :key="file.name">
              <code>{{ file.name }}</code>
              <span>{{ file.meta }}</span>
            </li>
          </ul>
        </div>

        <div class="ad-privacy__body">
          <ul class="ad-privacy__list">
            <li v-for="point in content.sections.privacy.points" :key="point.title" class="ad-privacy__item">
              <h3 class="ad-privacy__title">{{ point.title }}</h3>
              <p class="ad-privacy__desc">{{ point.desc }}</p>
            </li>
          </ul>

          <div class="ad-privacy__foot">
            <p class="ad-privacy__note">{{ content.sections.privacy.note }}</p>
            <a class="ad-btn ad-btn--ghost ad-privacy__cta" :href="withBase(content.sections.privacy.link.href)">
              <span>{{ content.sections.privacy.link.label }}</span>
              <GlyphIcon name="arrow" :size="15" />
            </a>
          </div>
        </div>
      </div>
    </section>

    </main>

    <!-- 06 · 下载与页脚 -->
    <footer class="ad-close">
      <div class="ad-wrap wrap ad-close__inner">
        <div class="ad-close__cta">
          <div>
            <p class="ad-eyebrow">{{ content.brand.name }}</p>
            <h2 id="ad-cta-title" class="ad-close__title">{{ content.sections.cta.title }}</h2>
            <p class="ad-close__lead">{{ content.sections.cta.lead }}</p>
          </div>
          <div class="ad-actions ad-actions--end">
            <a class="ad-btn ad-btn--primary" :href="content.hero.primary.href" target="_blank" rel="noreferrer">
              <GlyphIcon name="download" :size="17" />
              <span>{{ content.hero.primary.label }}</span>
            </a>
            <a class="ad-btn ad-btn--ghost" :href="withBase(content.hero.secondary.href)">
              <GlyphIcon name="book" :size="17" />
              <span>{{ content.hero.secondary.label }}</span>
            </a>
          </div>
        </div>

        <div class="ad-footer">
          <a class="ad-footer__brand" :href="content.brand.repo" target="_blank" rel="noreferrer">
            <img :src="asset(content.brand.logo)" alt="" width="22" height="22" loading="lazy" />
            <span>{{ content.brand.name }}</span>
          </a>

          <nav class="ad-footer__links" :aria-label="content.footer.nav">
            <a
              v-for="link in content.footer.links"
              :key="link.label"
              :href="link.external ? link.href : withBase(link.href)"
              :target="link.external ? '_blank' : undefined"
              :rel="link.external ? 'noreferrer' : undefined"
            >
              {{ link.label }}
            </a>
          </nav>

          <div class="ad-footer__end">
            <p class="ad-footer__meta">
              <span>{{ content.footer.license }}</span>
              <span>{{ content.footer.note }}</span>
            </p>
            <AvatarLink :size="24" />
          </div>
        </div>
      </div>
    </footer>
  </div>
</template>

<style scoped>
.ad-landing {
  --ad-nav: 64px;
  --ad-gut: clamp(20px, 5vw, 80px);
  width: 100%;
  overflow-x: clip;
  color: var(--ad-text-1);
  font-family: var(--ad-font-display);
}

.ad-wrap {
  width: min(100% - 2 * var(--ad-gut), 1280px);
  margin: 0 auto;
}

/* ---------- 共用 ---------- */
.ad-eyebrow {
  position: relative;
  display: block;
  margin: 0 0 16px;
  font-size: 13px;
  font-weight: 600;
  line-height: 1.2;
  color: var(--ad-text-3);
}
.ad-eyebrow::before {
  content: '';
  position: absolute;
  top: 0.42em;
  left: -13px;
  width: 6px;
  height: 6px;
  border-radius: 50%;
  background: var(--ad-accent);
}

.ad-head {
  max-width: 720px;
  margin: 0 0 48px;
}
.ad-head__title {
  margin: 0;
  font-size: clamp(30px, 3.2vw, 46px);
  line-height: 1.1;
  font-weight: 500;
  letter-spacing: -0.028em;
  color: var(--ad-text-1);
  text-wrap: balance;
}
.ad-head__lead {
  max-width: 620px;
  margin: 16px 0 0;
  font-size: 16.5px;
  line-height: 1.65;
  color: var(--ad-text-2);
}

.ad-actions {
  display: flex;
  flex-wrap: wrap;
  gap: 10px;
  margin-top: 28px;
}

.ad-more {
  margin: 32px 0 0;
}
.ad-more a {
  display: inline-flex;
  align-items: center;
  gap: 7px;
  padding-bottom: 2px;
  border-bottom: 1px solid transparent;
  font-size: 15px;
  font-weight: 500;
  color: var(--ad-accent);
  text-decoration: none;
  transition: gap 160ms ease, border-color 160ms ease;
}
.ad-more a:hover {
  gap: 10px;
  border-bottom-color: var(--ad-accent);
}

/* ---------- 首屏 ---------- */
.ad-hero {
  display: flex;
  align-items: center;
  min-height: 100svh;
  padding: calc(var(--ad-nav) + 24px) 0 64px;
}
.ad-hero__grid {
  display: grid;
  width: 100%;
  grid-template-columns: minmax(0, 0.9fr) minmax(0, 1.1fr);
  align-items: start;
  gap: 24px;
}
.ad-hero__copy {
  max-width: 520px;
  animation: adRise 620ms cubic-bezier(0.22, 1, 0.36, 1) both;
}
.ad-hero__title {
  margin: 0;
  font-size: clamp(34px, 4vw, 58px);
  line-height: 1.05;
  font-weight: 500;
  letter-spacing: -0.04em;
  color: var(--ad-text-1);
  text-wrap: balance;
}
.ad-hero__line {
  display: block;
}
.ad-hero__lead {
  margin: 22px 0 0;
  font-size: 16.5px;
  line-height: 1.7;
  color: var(--ad-text-2);
}
.ad-hero__facts {
  display: flex;
  flex-wrap: wrap;
  gap: 6px 20px;
  margin: 26px 0 0;
  padding: 0;
  list-style: none;
  font-size: 13px;
  color: var(--ad-text-3);
}
.ad-hero__facts li {
  display: inline-flex;
  align-items: center;
  gap: 20px;
}
.ad-hero__facts li + li::before {
  content: '';
  width: 3px;
  height: 3px;
  border-radius: 50%;
  background: var(--ad-line-strong);
}
.ad-hero__art {
  animation: adRise 720ms 80ms cubic-bezier(0.22, 1, 0.36, 1) both;
}
.ad-hero__shot {
  display: block;
  margin: 0;
}
.ad-hero__shot img {
  display: block;
  width: 100%;
  height: auto;
}

@keyframes adRise {
  from { opacity: 0; transform: translateY(16px); }
  to { opacity: 1; transform: none; }
}

/* ---------- 支持的应用 ---------- */
.ad-sec {
  display: flex;
  align-items: center;
  min-height: 100svh;
  padding: clamp(64px, 8vh, 96px) 0;
}
.ad-sec--surface {
  background: var(--ad-surface-2);
}
.ad-sec--dark {
  --band-ink: #f4f5f7;
  --band-ink-2: rgba(244, 245, 247, 0.7);
  --band-ink-3: rgba(244, 245, 247, 0.46);
  --band-line: rgba(255, 255, 255, 0.1);
  --band-line-2: rgba(255, 255, 255, 0.22);
  --band-accent: #8fa9ff;
  background: var(--ad-band);
  color: var(--band-ink);
}

.ad-agents {
  display: grid;
  grid-template-columns: repeat(7, minmax(0, 1fr));
  /* 名字在窄栏会折成两行：行高统一，卡片才不会被内容撑成高低不齐 */
  grid-auto-rows: 1fr;
  gap: 16px;
  margin: 0;
  padding: 0;
  list-style: none;
}
.ad-agent {
  display: flex;
  flex-direction: column;
  align-items: center;
  gap: 12px;
  height: 100%;
  padding: 20px 10px 16px;
  border: 1px solid var(--ad-line);
  border-radius: 12px;
  background: var(--ad-surface);
  text-align: center;
  text-decoration: none;
  transition: transform 180ms ease, border-color 180ms ease, box-shadow 180ms ease;
}
.ad-agent:hover {
  transform: translateY(-2px);
  border-color: var(--ad-line-strong);
  box-shadow: 0 10px 24px -18px rgba(20, 21, 26, 0.4);
}
.ad-agent__icon {
  --agent-icon-size: 64px;
  flex: none;
  border-radius: 12px;
  border: 1px solid var(--ad-line);
  transition: transform 180ms ease;
}
.ad-agent:hover .ad-agent__icon {
  transform: scale(1.04);
}
.ad-agent__name {
  font-size: 13.5px;
  font-weight: 500;
  line-height: 1.3;
  color: var(--ad-text-1);
  overflow-wrap: anywhere;
}
.ad-agent__caps {
  display: inline-flex;
  gap: 4px;
  margin-top: auto;
}
.ad-agent__caps i {
  width: 5px;
  height: 5px;
  border-radius: 50%;
  background: var(--ad-line-strong);
}
.ad-agent__caps i.is-on {
  background: var(--ad-accent);
}

.ad-legend {
  display: flex;
  flex-wrap: wrap;
  gap: 8px 20px;
  align-items: center;
  margin-top: 24px;
  font-size: 12.5px;
  color: var(--ad-text-3);
}
.ad-legend__label {
  font-weight: 600;
  color: var(--ad-text-2);
}

/* ---------- 两种装法 ---------- */
.ad-shapes {
  display: grid;
  grid-template-columns: repeat(2, minmax(0, 1fr));
  gap: 20px;
}
.ad-shape {
  display: flex;
  flex-direction: column;
  padding: 32px;
  border: 1px solid var(--ad-line);
  border-radius: 16px;
  background: var(--ad-surface);
}
.ad-art {
  display: flex;
  flex-direction: column;
  align-items: center;
  justify-content: center;
  gap: 10px;
  height: 148px;
  margin-bottom: 24px;
  border-radius: 11px;
  background: var(--ad-surface-2);
  overflow: hidden;
}
.ad-art--shot {
  position: relative;
  height: 250px;
}
.ad-art--shot::after {
  content: '';
  position: absolute;
  inset: auto 0 0;
  height: 28px;
  background: linear-gradient(to bottom, transparent, var(--ad-surface-2));
  pointer-events: none;
}
.ad-shot {
  display: block;
  width: 100%;
  height: 100%;
}
.ad-shot img {
  display: block;
  width: 100%;
  height: 100%;
  object-fit: cover;
  object-position: top center;
}
.ad-palette {
  display: flex;
  align-items: center;
  gap: 8px;
  width: 78%;
  padding: 7px 10px;
  border-radius: 8px;
  background: var(--ad-surface);
  border: 1px solid var(--ad-line);
  box-shadow: 0 8px 20px -16px rgba(20, 21, 26, 0.4);
}
.ad-palette__brand {
  display: inline-flex;
  align-items: center;
  gap: 5px;
  font-size: 11px;
  font-weight: 600;
  color: var(--ad-text-1);
  white-space: nowrap;
}
.ad-palette__brand img {
  display: block;
  width: 16px;
  height: 16px;
}
.ad-palette__query {
  flex: 1;
  font-size: 10.5px;
  color: var(--ad-text-3);
  white-space: nowrap;
  overflow: hidden;
  text-overflow: ellipsis;
}
.ad-palette__key {
  padding: 1px 5px;
  border-radius: 4px;
  background: var(--ad-surface-2);
  font-size: 9px;
  color: var(--ad-text-3);
}
.ad-palette__rows {
  display: flex;
  flex-direction: column;
  gap: 3px;
  width: 60%;
  font-size: 9.5px;
  color: var(--ad-text-3);
}
.ad-palette__rows span {
  padding: 2px 7px;
  border-radius: 4px;
  white-space: nowrap;
}
.ad-palette__rows span.is-active {
  background: var(--ad-surface);
  color: var(--ad-text-1);
  box-shadow: 0 0 0 1px var(--ad-line);
}

.ad-miniwin {
  width: 62%;
  border-radius: 8px;
  background: var(--ad-surface);
  border: 1px solid var(--ad-line);
  box-shadow: 0 8px 20px -16px rgba(20, 21, 26, 0.4);
  overflow: hidden;
}
.ad-miniwin__bar {
  display: flex;
  gap: 4px;
  padding: 6px 8px;
  border-bottom: 1px solid var(--ad-line);
}
.ad-miniwin__bar i {
  width: 5px;
  height: 5px;
  border-radius: 50%;
  background: var(--ad-line-strong);
}
.ad-miniwin__rows {
  display: flex;
  flex-direction: column;
  gap: 5px;
  padding: 8px;
}
.ad-miniwin__rows i {
  display: block;
  height: 5px;
  border-radius: 3px;
  background: var(--ad-surface-2);
}
.ad-miniwin__rows i:nth-child(2) { width: 72%; }
.ad-miniwin__rows i:nth-child(3) { width: 48%; }
.ad-tray {
  display: inline-flex;
  align-items: center;
  gap: 5px;
  padding: 4px 8px;
  border-radius: 6px;
  background: var(--ad-surface);
  border: 1px solid var(--ad-line);
  font-size: 9.5px;
  color: var(--ad-text-2);
}
.ad-tray img {
  display: block;
  width: 14px;
  height: 14px;
}
.ad-shape__head {
  display: flex;
  flex-wrap: wrap;
  align-items: baseline;
  justify-content: space-between;
  gap: 8px 12px;
}
.ad-shape__title {
  margin: 0;
  font-size: clamp(20px, 1.6vw, 24px);
  font-weight: 600;
  letter-spacing: -0.015em;
  color: var(--ad-text-1);
}
.ad-shape__badge {
  margin: 0;
  font-size: 12.5px;
  color: var(--ad-text-3);
}
.ad-shape__desc {
  margin: 12px 0 0;
  font-size: 15.5px;
  line-height: 1.6;
  color: var(--ad-text-2);
}
.ad-specs {
  margin: 24px 0 0;
  border-top: 1px solid var(--ad-line);
}
.ad-specs__row {
  display: grid;
  grid-template-columns: 76px minmax(0, 1fr);
  gap: 16px;
  padding: 11px 0;
  border-bottom: 1px solid var(--ad-line);
  font-size: 13.5px;
}
.ad-specs dt { color: var(--ad-text-3); }
.ad-specs dd { margin: 0; color: var(--ad-text-1); }
.ad-shape__fit {
  margin: 20px 0 0;
  font-size: 13.5px;
  line-height: 1.6;
  color: var(--ad-text-2);
}

/* ---------- 本地网关 ---------- */
.ad-gateway {
  display: flex;
  flex-direction: column;
  gap: 40px;
}
.ad-gateway__top {
  display: grid;
  grid-template-columns: repeat(2, minmax(0, 1fr));
  align-items: start;
  gap: 24px;
}
.ad-gateway .ad-eyebrow {
  color: var(--band-ink-3);
}
.ad-gateway .ad-eyebrow::before {
  background: var(--band-accent);
}
.ad-gateway .ad-head__title {
  color: var(--band-ink);
}
.ad-gateway__lead {
  max-width: 520px;
  margin: 16px 0 0;
  font-size: 16.5px;
  line-height: 1.65;
  color: var(--band-ink-2);
  text-wrap: pretty;
}
.ad-gateway__list {
  display: grid;
  gap: 10px;
  margin: 24px 0 0;
  padding: 0;
  list-style: none;
}
.ad-gateway__list li {
  position: relative;
  padding-left: 0;
  font-size: 14.5px;
  line-height: 1.55;
  color: var(--band-ink-2);
  text-wrap: pretty;
}
.ad-gateway__list li::before {
  content: '';
  position: absolute;
  top: 0.62em;
  left: -16px;
  width: 6px;
  height: 6px;
  border-radius: 50%;
  background: var(--band-accent);
}

.ad-life {
  display: grid;
  grid-template-columns: repeat(4, minmax(0, 1fr));
  gap: 24px;
  margin: 0;
  padding: 0;
  list-style: none;
}
.ad-life__item {
  padding-top: 18px;
  border-top: 1px solid var(--band-line);
}
.ad-life__n {
  display: block;
  font-family: var(--ad-font-mono);
  font-size: 12px;
  color: var(--band-accent);
}
.ad-life__title {
  margin: 8px 0 0;
  font-size: 16px;
  font-weight: 600;
  color: var(--band-ink);
}
.ad-life__desc {
  margin: 4px 0 0;
  font-size: 13.5px;
  line-height: 1.55;
  color: var(--band-ink-3);
}
.ad-gateway__more {
  margin: 0;
}
.ad-gateway__more a {
  color: var(--band-accent);
}
.ad-gateway__more a:hover {
  border-bottom-color: var(--band-accent);
}

/* ---------- 数据与隐私 ---------- */
.ad-privacy {
  display: flex;
  flex-direction: column;
  gap: 32px;
}
.ad-privacy__head {
  display: grid;
  grid-template-columns: repeat(2, minmax(0, 1fr));
  align-items: start;
  gap: 24px;
}
.ad-path {
  margin: 0;
  width: 100%;
  justify-self: stretch;
  text-align: right;
  font-family: var(--ad-font-mono);
  font-size: clamp(34px, 4vw, 58px);
  line-height: 1;
  letter-spacing: -0.03em;
  color: var(--ad-text-1);
  white-space: nowrap;
}
.ad-files {
  overflow: hidden;
}
.ad-files__bar {
  display: flex;
  align-items: center;
  gap: 12px;
  padding: 10px 0 6px;
  background: transparent;
}
.ad-files__bar code {
  font-family: var(--ad-font-mono);
  font-size: 12px;
  color: var(--ad-text-2);
}
.ad-files__lock {
  margin-left: auto;
  padding: 2px 8px;
  border-radius: 999px;
  border: 1px solid var(--ad-line);
  font-family: var(--ad-font-mono);
  font-size: 10.5px;
  color: var(--ad-text-2);
}
.ad-files__list {
  display: grid;
  grid-template-columns: repeat(2, minmax(0, 1fr));
  gap: 0 40px;
  margin: 0;
  padding: 6px 0;
  list-style: none;
}
.ad-files__list li {
  display: flex;
  align-items: center;
  justify-content: space-between;
  gap: 16px;
  padding: 10px 0;
  border-bottom: 1px solid var(--ad-line);
  font-size: 12.5px;
}
.ad-files__list li:nth-last-child(-n + 2) {
  border-bottom: 0;
}
.ad-files__list code {
  font-family: var(--ad-font-mono);
  font-size: 12px;
  color: var(--ad-text-1);
  overflow: hidden;
  text-overflow: ellipsis;
  white-space: nowrap;
}
.ad-files__list li span {
  color: var(--ad-text-3);
  white-space: nowrap;
}
.ad-privacy__list {
  display: grid;
  grid-template-columns: repeat(3, minmax(0, 1fr));
  gap: 32px;
  margin: 0;
  padding: 0;
  list-style: none;
}
.ad-privacy__item {
  padding-top: 16px;
  border-top: 1px solid var(--ad-line);
}
.ad-privacy__title {
  margin: 0;
  font-size: clamp(20px, 1.6vw, 24px);
  font-weight: 600;
  line-height: 1.3;
  color: var(--ad-text-1);
}
.ad-privacy__desc {
  margin: 8px 0 0;
  font-size: 14.5px;
  line-height: 1.65;
  color: var(--ad-text-2);
}
.ad-privacy__foot {
  display: flex;
  flex-direction: column;
  align-items: flex-start;
  gap: 16px;
}
.ad-privacy__note {
  max-width: 760px;
  margin: 0;
  font-size: 14px;
  line-height: 1.7;
  color: var(--ad-text-2);
}
.ad-privacy__cta {
  flex: none;
  min-height: 44px;
  padding: 0 16px;
  font-size: 14px;
}

/* ---------- 收尾与页脚 ---------- */
.ad-close {
  display: flex;
  align-items: center;
  min-height: 100svh;
  padding: clamp(64px, 8vh, 96px) 0 0;
  border-top: 1px solid var(--ad-line);
}
.ad-close__inner {
  display: flex;
  flex-direction: column;
  justify-content: flex-start;
  gap: 0;
  min-height: calc(100svh - clamp(64px, 8vh, 96px));
  padding-bottom: 72px;
}
.ad-close__cta {
  display: flex;
  flex-wrap: wrap;
  align-items: flex-end;
  justify-content: space-between;
  gap: 32px;
  margin-top: auto;
  margin-bottom: auto;
  padding: clamp(24px, 6vh, 48px) 0;
}
.ad-close__title {
  margin: 0;
  font-size: clamp(32px, 4vw, 54px);
  line-height: 1.06;
  font-weight: 500;
  letter-spacing: -0.032em;
  color: var(--ad-text-1);
  text-wrap: balance;
}
.ad-close__lead {
  max-width: 560px;
  margin: 16px 0 0;
  font-size: 16px;
  line-height: 1.65;
  color: var(--ad-text-2);
}
.ad-actions--end {
  margin-top: 0;
}

.ad-footer {
  display: flex;
  flex-wrap: wrap;
  align-items: center;
  justify-content: space-between;
  gap: 16px 28px;
  padding-top: 24px;
  border-top: 1px solid var(--ad-line);
}
.ad-footer__brand {
  display: inline-flex;
  align-items: center;
  gap: 8px;
  font-size: 14px;
  font-weight: 600;
  color: var(--ad-text-1);
  text-decoration: none;
}
.ad-footer__brand img {
  width: 22px;
  height: 22px;
}
.ad-footer__links {
  display: flex;
  flex-wrap: wrap;
  gap: 8px 20px;
}
.ad-footer__links a {
  font-size: 13px;
  color: var(--ad-text-2);
  text-decoration: none;
}
.ad-footer__links a:hover {
  color: var(--ad-text-1);
}
.ad-footer__meta {
  display: flex;
  align-items: center;
  gap: 14px;
  margin: 0;
  font-size: 12.5px;
  color: var(--ad-text-3);
}
.ad-footer__end {
  display: flex;
  align-items: center;
  gap: 14px;
}

@media (min-width: 1100px) {
  .ad-footer {
    display: grid;
    grid-template-columns: repeat(12, minmax(0, 1fr));
    gap: 24px;
    align-items: start;
  }
  .ad-footer__brand {
    grid-column: 1 / span 4;
  }
  .ad-footer__links {
    grid-column: 5 / span 4;
    display: grid;
    grid-auto-flow: column;
    grid-template-columns: repeat(2, minmax(0, 1fr));
    grid-template-rows: repeat(3, auto);
    gap: 8px 24px;
  }
  .ad-footer__end {
    grid-column: 9 / span 4;
    justify-content: flex-end;
  }
}

/* ---------- 响应式 ---------- */
@media (max-width: 1100px) {
  .ad-agents {
    grid-template-columns: repeat(4, minmax(0, 1fr));
  }
}

@media (max-width: 960px) {
  .ad-hero {
    min-height: calc(100svh - var(--ad-nav));
    padding: 24px 0 48px;
  }
  .ad-hero__grid {
    grid-template-columns: minmax(0, 1fr);
    gap: 24px;
  }
  .ad-hero__copy { max-width: 640px; }
  .ad-hero__art { max-width: 680px; }
}

@media (max-width: 860px) {
  .ad-sec {
    min-height: auto;
    padding: 72px 0;
  }
  .ad-close {
    min-height: auto;
  }
  .ad-close__inner {
    min-height: auto;
  }
  .ad-shapes {
    grid-template-columns: minmax(0, 1fr);
  }
  .ad-close__cta {
    align-items: flex-start;
    flex-direction: column;
  }
  .ad-head {
    margin-bottom: 36px;
  }
  .ad-privacy__head {
    grid-template-columns: minmax(0, 1fr);
    align-items: start;
  }
  .ad-gateway__top {
    grid-template-columns: minmax(0, 1fr);
    gap: 32px;
  }
  .ad-life {
    grid-template-columns: repeat(2, minmax(0, 1fr));
  }
  .ad-files__list {
    grid-template-columns: minmax(0, 1fr);
  }
  .ad-files__list li:nth-last-child(-n + 2) {
    border-bottom: 1px solid var(--ad-line);
  }
  .ad-files__list li:last-child {
    border-bottom: 0;
  }
  .ad-privacy__list {
    grid-template-columns: minmax(0, 1fr);
    gap: 20px;
  }
  .ad-privacy__foot {
    flex-direction: column;
    gap: 20px;
  }
}

@media (max-width: 600px) {
  .ad-agent__icon {
    --agent-icon-size: 56px;
  }
  .ad-life {
    grid-template-columns: minmax(0, 1fr);
  }
  .ad-art--shot {
    height: 200px;
  }
  .ad-agents {
    grid-template-columns: repeat(3, minmax(0, 1fr));
    gap: 10px;
  }
  .ad-actions {
    width: 100%;
    flex-direction: column;
  }
  .ad-actions .ad-btn {
    width: 100%;
    justify-content: center;
  }
  .ad-footer {
    flex-direction: column;
    align-items: flex-start;
  }
  .ad-more a,
  .ad-footer__brand,
  .ad-footer__links a {
    display: inline-flex;
    align-items: center;
    min-height: 44px;
  }
  .ad-privacy__cta {
    width: 100%;
    justify-content: center;
  }
  .ad-footer__links {
    gap: 0 20px;
  }
  .ad-path {
    font-size: clamp(28px, 9vw, 40px);
  }
}

@media (prefers-reduced-motion: reduce) {
  .ad-hero__copy,
  .ad-hero__art {
    animation: none;
  }
  .ad-agent,
  .ad-agent__icon,
  .ad-btn {
    transition: none;
  }
}
</style>
