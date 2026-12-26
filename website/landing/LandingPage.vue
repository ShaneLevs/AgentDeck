<script setup>
/**
 * 落地页正文。
 *
 * 顶部导航由 VitePress 默认主题提供，这里接管从导航栏到页脚之间的全部内容。
 * 文案按语言取 content.js 里的一套，中英文共用同一套版式。
 *
 * 版面按「一屏一页」组织：一整页一个 section，滚动容器按窗口高度吸附换页，
 * 左侧固定页码可点击跳转，键盘 ↑↓ / PageUp / PageDown / Home / End 也能翻页。
 * 首屏激光光束（LaserFlow）、逐字标题（SplitText）、数字计数（CountUp）、
 * 卡片聚光与连线光点都只在对应页激活时播放，并遵循 prefers-reduced-motion。
 */
import { computed, onBeforeUnmount, onMounted, ref } from 'vue'
import { useData, withBase } from 'vitepress'
import GatewayFlow from './components/GatewayFlow.vue'
import GlyphIcon from './components/GlyphIcon.vue'
import AgentIcon from './components/AgentIcon.vue'
import AvatarLink from './components/AvatarLink.vue'
import LaserFlow from './components/LaserFlow.vue'
import SplitText from './components/SplitText.vue'
import CountUp from './components/CountUp.vue'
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

/* ---------- 翻页与页码 ---------- */
const deckRef = ref(null)
const artRef = ref(null)
const active = ref(0)
const progress = ref(0)
const pad = (n) => String(n).padStart(2, '0')
const activeDark = computed(() => active.value === 0 || active.value === 3)

const prefersReduced = () =>
  typeof window !== 'undefined' && window.matchMedia?.('(prefers-reduced-motion: reduce)').matches

const slides = () => Array.from(deckRef.value?.querySelectorAll('.ad-slide') || [])

const updateProgress = () => {
  const deck = deckRef.value
  if (!deck) return
  const total = deck.scrollHeight
  progress.value = total > 0 ? Math.min(1, Math.max(0, (deck.scrollTop + deck.clientHeight) / total)) : 0
}

const updateActive = () => {
  const deck = deckRef.value
  if (!deck) return
  updateProgress()
  const deckRect = deck.getBoundingClientRect()
  let best = active.value
  let bestArea = -1
  slides().forEach((el, index) => {
    const rect = el.getBoundingClientRect()
    const visible = Math.min(rect.bottom, deckRect.bottom) - Math.max(rect.top, deckRect.top)
    if (visible > bestArea) {
      bestArea = visible
      best = index
    }
  })
  active.value = best
}

let ticking = false
const onScroll = () => {
  if (ticking) return
  ticking = true
  requestAnimationFrame(() => {
    ticking = false
    updateActive()
  })
}

const goTo = (index) => {
  const deck = deckRef.value
  const list = slides()
  if (!deck || !list.length) return
  const next = Math.min(list.length - 1, Math.max(0, index))
  deck.scrollTo({
    top: list[next].offsetTop,
    behavior: prefersReduced() ? 'auto' : 'smooth',
  })
}

const onKeydown = (event) => {
  if (event.defaultPrevented || event.metaKey || event.ctrlKey || event.altKey) return
  const target = event.target
  if (
    target &&
    (target.tagName === 'INPUT' ||
      target.tagName === 'TEXTAREA' ||
      target.tagName === 'SELECT' ||
      target.isContentEditable)
  ) {
    return
  }
  const key = event.key
  if (key === 'ArrowDown' || key === 'PageDown') {
    event.preventDefault()
    goTo(active.value + 1)
  } else if (key === 'ArrowUp' || key === 'PageUp') {
    event.preventDefault()
    goTo(active.value - 1)
  } else if (key === 'Home') {
    event.preventDefault()
    goTo(0)
  } else if (key === 'End') {
    event.preventDefault()
    goTo(slides().length - 1)
  }
}

/* 安装方式卡片的聚光跟随 */
const onSpot = (event) => {
  const el = event.currentTarget
  const rect = el.getBoundingClientRect()
  el.style.setProperty('--mx', `${event.clientX - rect.left}px`)
  el.style.setProperty('--my', `${event.clientY - rect.top}px`)
}

let observer = null
onMounted(() => {
  updateActive()
  updateProgress()
  window.addEventListener('keydown', onKeydown)
  window.addEventListener('resize', onScroll, { passive: true })
  const deck = deckRef.value
  if (deck && 'IntersectionObserver' in window) {
    observer = new IntersectionObserver(updateActive, {
      root: deck,
      threshold: [0.15, 0.4, 0.65, 0.85],
    })
    slides().forEach((el) => observer.observe(el))
  }
})

onBeforeUnmount(() => {
  window.removeEventListener('keydown', onKeydown)
  window.removeEventListener('resize', onScroll)
  observer?.disconnect()
})
</script>

<template>
  <div class="ad-landing">
    <!-- 右侧页码：小圆点，当前页拉长成胶囊并显示滚动进度 -->
    <nav class="ad-rail" :class="{ 'is-dark': activeDark }" :aria-label="content.deck.nav">
      <ol class="ad-rail__list">
        <li v-for="(item, index) in content.deck.items" :key="item.id">
          <button
            type="button"
            class="ad-rail__btn"
            :class="{ 'is-current': active === index }"
            :aria-current="active === index ? 'true' : undefined"
            :aria-label="`${pad(index + 1)} ${item.label}`"
            @click="goTo(index)"
          >
            <span class="ad-rail__dot" aria-hidden="true">
              <span
                v-if="active === index"
                class="ad-rail__fill"
                :style="{ height: `${Math.round(progress * 100)}%` }"
              />
            </span>
          </button>
        </li>
      </ol>
    </nav>

    <div ref="deckRef" class="ad-deck" @scroll.passive="onScroll">
      <!-- 01 · 首屏 -->
      <section
        id="top"
        class="ad-slide ad-hero"
        :class="{ 'is-active': active === 0 }"
        aria-labelledby="ad-hero-title"
      >
        <div class="ad-hero__fx" aria-hidden="true">
          <LaserFlow
            :surface-ref="artRef"
            :beam-position="0.85"
            color="#3b82f6"
            :intensity="1.35"
            :beam-width="1.4"
            :flare="1.2"
            :spread="1.05"
            :spill="1"
            :fog="0.18"
            :dust="1.15"
            :streaks="1.25"
            :dots="0.9"
            :pulse="1.4"
            :speed="1.2"
            :mouse-interaction="true"
          />
        </div>

        <div class="ad-wrap wrap">
          <div class="ad-hero__grid hero-text">
            <div class="ad-hero__copy">
              <p class="ad-eyebrow ad-reveal"><span class="ad-shine">{{ content.hero.eyebrow }}</span></p>
              <SplitText
                id="ad-hero-title"
                tag="h1"
                class="ad-hero__title"
                :lines="content.hero.titleLines"
                :active="active === 0"
                :delay="120"
                :step="16"
              />
              <p class="ad-hero__lead ad-reveal" :style="{ '--d': '520ms' }">{{ content.hero.lead }}</p>

              <div class="ad-actions ad-reveal" :style="{ '--d': '640ms' }">
                <a class="ad-btn ad-btn--primary ad-btn--glow" :href="content.hero.primary.href" target="_blank" rel="noreferrer">
                  <GlyphIcon name="download" :size="17" />
                  <span>{{ content.hero.primary.label }}</span>
                </a>
                <a class="ad-btn ad-btn--ghost" :href="withBase(content.hero.secondary.href)">
                  <GlyphIcon name="book" :size="17" />
                  <span>{{ content.hero.secondary.label }}</span>
                </a>
              </div>

              <ul class="ad-hero__facts ad-reveal" :style="{ '--d': '760ms' }">
                <li v-for="fact in content.hero.facts" :key="fact">{{ fact }}</li>
              </ul>
            </div>

            <div class="ad-hero__art">
              <!-- 只展示截图上半部分，参考窗口本体：激光从右上角落下 -->
              <div ref="artRef" class="ad-hero__shot">
                <picture class="ad-hero__picture">
                  <source :srcset="shot('hero-shared-config', 'webp')" type="image/webp" />
                  <img
                    :src="shot('hero-shared-config')"
                    width="2200"
                    height="1800"
                    :alt="isEnglish
                      ? 'AgentDeck desktop app in shared config: app list on the left, tabs on top and a provider list'
                      : 'AgentDeck 桌面版通用配置：左侧应用列表、顶部页签和供应商模型列表'"
                    fetchpriority="high"
                    decoding="async"
                  />
                </picture>
              </div>
            </div>
          </div>
        </div>

        <button
          type="button"
          class="ad-hero__scroll ad-reveal"
          :style="{ '--d': '900ms' }"
          @click="goTo(1)"
        >
          <span>{{ content.hero.scrollHint }}</span>
          <span class="ad-hero__scroll-line" aria-hidden="true" />
        </button>
      </section>

      <!-- 02 · 支持的应用 -->
      <section
        id="agents"
        class="ad-slide ad-sec"
        :class="{ 'is-active': active === 1 }"
        aria-labelledby="ad-agents-title"
      >
        <div class="ad-wrap wrap">
          <header class="ad-head">
            <p class="ad-eyebrow ad-reveal"><span class="ad-shine">{{ content.sections.agents.eyebrow }}</span></p>
            <h2 id="ad-agents-title" class="ad-head__title ad-reveal" :style="{ '--d': '60ms' }">
              <CountUp
                class="ad-count"
                :to="content.sections.agents.titleCount"
                :duration="1100"
                :play="active === 1"
              />{{ content.sections.agents.titleAfter }}
            </h2>
            <p class="ad-head__lead ad-reveal" :style="{ '--d': '120ms' }">{{ content.sections.agents.lead }}</p>
          </header>

          <ul class="ad-agents">
            <li
              v-for="(agent, index) in agents"
              :key="agent.id"
              class="ad-reveal"
              :style="{ '--d': `${140 + index * 30}ms` }"
            >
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

          <div class="ad-legend ad-reveal" :style="{ '--d': '620ms' }">
            <span class="ad-legend__label">{{ content.sections.agents.legend }}</span>
            <span class="ad-legend__note">{{ content.sections.agents.legendNote }}</span>
          </div>

          <p class="ad-more ad-reveal" :style="{ '--d': '680ms' }">
            <a :href="docsHref">
              {{ content.agentsFooter.label }}
              <GlyphIcon name="arrow" :size="15" />
            </a>
          </p>
        </div>
      </section>

      <!-- 03 · 两种装法 -->
      <section
        id="install"
        class="ad-slide ad-sec ad-sec--surface"
        :class="{ 'is-active': active === 2 }"
        aria-labelledby="ad-shapes-title"
      >
        <div class="ad-wrap wrap">
          <header class="ad-head">
            <p class="ad-eyebrow ad-reveal"><span class="ad-shine">{{ content.sections.shapes.eyebrow }}</span></p>
            <h2 id="ad-shapes-title" class="ad-head__title ad-reveal" :style="{ '--d': '60ms' }">
              {{ content.sections.shapes.title }}
            </h2>
            <p class="ad-head__lead ad-reveal" :style="{ '--d': '120ms' }">{{ content.sections.shapes.lead }}</p>
          </header>

          <div class="ad-shapes">
            <article
              v-for="(shape, shapeIndex) in content.shapes"
              :key="shape.id"
              class="ad-shape ad-reveal"
              :style="{ '--d': `${150 + shapeIndex * 90}ms` }"
              @pointermove="onSpot"
            >
              <div v-if="shape.id === 'utools'" class="ad-art ad-art--shot">
                <picture class="ad-shot">
                  <source :srcset="shot('utools-shared-config', 'webp')" type="image/webp" />
                  <img
                    :src="shot('utools-shared-config')"
                    width="1800"
                    height="1400"
                    :alt="isEnglish
                      ? 'AgentDeck shared config panel opened in uTools'
                      : 'uTools 中打开的 AgentDeck 通用配置面板'"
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
                    :alt="isEnglish
                      ? 'AgentDeck desktop tray panel: gateway status and monthly usage'
                      : 'AgentDeck 桌面版托盘面板：网关运行状态和本月调用统计'"
                    loading="lazy"
                    decoding="async"
                  />
                </picture>
              </div>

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

          <p class="ad-more ad-reveal" :style="{ '--d': '380ms' }">
            <a :href="withBase(content.shapesFooter.href)">
              {{ content.shapesFooter.label }}
              <GlyphIcon name="arrow" :size="15" />
            </a>
          </p>
        </div>
      </section>

      <!-- 04 · 本地网关 -->
      <section
        id="gateway"
        class="ad-slide ad-sec ad-sec--dark"
        :class="{ 'is-active': active === 3 }"
        aria-labelledby="ad-gateway-title"
      >
        <div class="ad-wrap wrap ad-gateway">
          <div class="ad-gateway__top">
            <div class="ad-gateway__copy">
              <p class="ad-eyebrow ad-reveal"><span class="ad-shine">{{ content.sections.gateway.eyebrow }}</span></p>
              <h2 id="ad-gateway-title" class="ad-head__title ad-reveal" :style="{ '--d': '60ms' }">
                {{ content.sections.gateway.title }}
              </h2>
              <p class="ad-gateway__lead ad-reveal" :style="{ '--d': '120ms' }">{{ content.sections.gateway.lead }}</p>
              <ul class="ad-gateway__list">
                <li
                  v-for="(line, lineIndex) in content.sections.gateway.bullets"
                  :key="line"
                  class="ad-reveal"
                  :style="{ '--d': `${190 + lineIndex * 70}ms` }"
                >{{ line }}</li>
              </ul>
            </div>

            <div class="ad-gateway__art ad-reveal" :style="{ '--d': '220ms' }">
              <GatewayFlow
                :diagram="content.sections.gateway.diagram"
                :icons="connectorIcons"
                :active="active === 3"
              />
            </div>
          </div>

          <ol class="ad-life">
            <li
              v-for="(step, stepIndex) in content.sections.gateway.steps"
              :key="step.n"
              class="ad-life__item ad-reveal"
              :style="{ '--d': `${340 + stepIndex * 80}ms` }"
            >
              <span class="ad-life__n">{{ step.n }}</span>
              <p class="ad-life__title">{{ step.title }}</p>
              <p class="ad-life__desc">{{ step.desc }}</p>
            </li>
          </ol>

          <p class="ad-more ad-gateway__more ad-reveal" :style="{ '--d': '700ms' }">
            <a :href="withBase(content.sections.gateway.link.href)">
              {{ content.sections.gateway.link.label }}
              <GlyphIcon name="arrow" :size="15" />
            </a>
          </p>
        </div>
      </section>

      <!-- 05 · 数据与隐私 -->
      <section
        id="privacy"
        class="ad-slide ad-sec"
        :class="{ 'is-active': active === 4 }"
        aria-labelledby="ad-privacy-title"
      >
        <div class="ad-wrap wrap ad-privacy">
          <div class="ad-privacy__head">
            <div>
              <p class="ad-eyebrow ad-reveal"><span class="ad-shine">{{ content.sections.privacy.eyebrow }}</span></p>
              <h2 id="ad-privacy-title" class="ad-head__title ad-reveal" :style="{ '--d': '60ms' }">
                {{ content.sections.privacy.title }}
              </h2>
              <p class="ad-head__lead ad-reveal" :style="{ '--d': '120ms' }">{{ content.sections.privacy.lead }}</p>
            </div>
            <SplitText
              tag="p"
              class="ad-path ad-reveal"
              :style="{ '--d': '100ms' }"
              :lines="[content.sections.privacy.path]"
              :active="active === 4"
              :delay="180"
              :step="34"
            />
          </div>

          <div class="ad-files ad-reveal" :style="{ '--d': '200ms' }" role="img" aria-label="数据目录：一个文档一个 JSON 文件，密钥单独加密保存">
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
              <li
                v-for="(point, pointIndex) in content.sections.privacy.points"
                :key="point.title"
                class="ad-privacy__item ad-reveal"
                :style="{ '--d': `${300 + pointIndex * 80}ms` }"
              >
                <h3 class="ad-privacy__title">{{ point.title }}</h3>
                <p class="ad-privacy__desc">{{ point.desc }}</p>
              </li>
            </ul>

            <div class="ad-privacy__foot ad-reveal" :style="{ '--d': '560ms' }">
              <p class="ad-privacy__note">{{ content.sections.privacy.note }}</p>
              <a class="ad-btn ad-btn--ghost ad-privacy__cta" :href="withBase(content.sections.privacy.link.href)">
                <span>{{ content.sections.privacy.link.label }}</span>
                <GlyphIcon name="arrow" :size="15" />
              </a>
            </div>
          </div>
        </div>
      </section>

      <!-- 06 · 下载与页脚 -->
      <section
        id="download"
        class="ad-slide ad-close"
        :class="{ 'is-active': active === 5 }"
        aria-labelledby="ad-cta-title"
      >
        <div class="ad-wrap wrap ad-close__inner">
          <div class="ad-close__cta">
            <div>
              <p class="ad-close__brand ad-reveal">{{ content.brand.name }}</p>
              <h2 id="ad-cta-title" class="ad-close__title ad-reveal" :style="{ '--d': '70ms' }">
                {{ content.sections.cta.title }}
              </h2>
              <p class="ad-close__lead ad-reveal" :style="{ '--d': '140ms' }">{{ content.sections.cta.lead }}</p>
            </div>
            <div class="ad-actions ad-actions--end ad-reveal" :style="{ '--d': '220ms' }">
              <a class="ad-btn ad-btn--primary ad-btn--glow" :href="content.hero.primary.href" target="_blank" rel="noreferrer">
                <GlyphIcon name="download" :size="17" />
                <span>{{ content.hero.primary.label }}</span>
              </a>
              <a class="ad-btn ad-btn--ghost" :href="withBase(content.hero.secondary.href)">
                <GlyphIcon name="book" :size="17" />
                <span>{{ content.hero.secondary.label }}</span>
              </a>
            </div>
          </div>

          <footer class="ad-footer ad-reveal" :style="{ '--d': '320ms' }">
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
          </footer>
        </div>
      </section>
    </div>
  </div>
</template>

<style scoped>
.ad-landing {
  --ad-nav: 64px;
  --ad-gut: clamp(20px, 5vw, 80px);
  position: relative;
  width: 100%;
  color: var(--ad-text-1);
  font-family: var(--ad-font-display);
}

.ad-wrap {
  width: min(100% - 2 * var(--ad-gut), 1280px);
  margin: 0 auto;
}

/* ---------- 翻页容器与左侧页码 ---------- */
.ad-deck {
  position: relative;
  height: calc(100vh - var(--ad-nav));
  height: calc(100dvh - var(--ad-nav));
  overflow-x: hidden;
  overflow-y: auto;
  scroll-snap-type: y mandatory;
  overscroll-behavior: contain;
  scrollbar-width: none;
  -ms-overflow-style: none;
}
.ad-deck::-webkit-scrollbar {
  display: none;
}

@media (min-width: 960px) {
  .ad-deck {
    height: 100vh;
    height: 100dvh;
  }
}

.ad-slide {
  position: relative;
  display: flex;
  align-items: center;
  box-sizing: border-box;
  width: 100%;
  min-height: 100%;
  padding: clamp(18px, 4.2vh, 48px) 0;
  scroll-snap-align: start;
  scroll-snap-stop: always;
}

.ad-rail {
  --rail-color: #6e6e73;
  --rail-dot-bg: rgba(20, 21, 26, 0.1);
  --rail-dot-bg-strong: rgba(20, 21, 26, 0.2);
  --rail-track: rgba(20, 21, 26, 0.1);
  --rail-fill: #1a5ce0;
  position: fixed;
  top: calc(50% + var(--ad-nav) / 2);
  right: clamp(10px, 1.8vw, 24px);
  z-index: 40;
  transform: translateY(-50%);
  color: var(--rail-color);
  transition: color 300ms ease;
}
.ad-rail.is-dark {
  --rail-color: rgba(245, 247, 251, 0.72);
  --rail-dot-bg: rgba(255, 255, 255, 0.14);
  --rail-dot-bg-strong: rgba(255, 255, 255, 0.26);
  --rail-track: rgba(255, 255, 255, 0.14);
  --rail-fill: #9cc0ff;
}
.dark .ad-rail:not(.is-dark) {
  --rail-color: #b9bbc4;
  --rail-dot-bg: rgba(255, 255, 255, 0.14);
  --rail-dot-bg-strong: rgba(255, 255, 255, 0.26);
  --rail-track: rgba(255, 255, 255, 0.14);
  --rail-fill: #9cb4ff;
}
.ad-rail__list {
  display: flex;
  flex-direction: column;
  align-items: center;
  gap: 2px;
  margin: 0;
  padding: 0;
  list-style: none;
}
.ad-rail__btn {
  display: flex;
  align-items: center;
  justify-content: center;
  width: 32px;
  height: 32px;
  padding: 0;
  border: 0;
  border-radius: 999px;
  background: transparent;
  color: inherit;
  cursor: pointer;
  transition: height 340ms cubic-bezier(0.22, 1, 0.36, 1);
}
.ad-rail__btn.is-current {
  height: 44px;
}
.ad-rail__dot {
  position: relative;
  display: block;
  width: 10px;
  height: 10px;
  overflow: hidden;
  border: 0;
  border-radius: 999px;
  background: var(--rail-dot-bg);
  -webkit-backdrop-filter: blur(10px) saturate(1.2);
  backdrop-filter: blur(10px) saturate(1.2);
  transition:
    height 340ms cubic-bezier(0.22, 1, 0.36, 1),
    background-color 240ms ease,
    -webkit-backdrop-filter 240ms ease,
    backdrop-filter 240ms ease;
}
.ad-rail__btn:hover .ad-rail__dot,
.ad-rail__btn:focus-visible .ad-rail__dot {
  background: var(--rail-dot-bg-strong);
}
.ad-rail__btn.is-current .ad-rail__dot {
  height: 38px;
  background: var(--rail-track);
  -webkit-backdrop-filter: blur(12px) saturate(1.2);
  backdrop-filter: blur(12px) saturate(1.2);
}
.ad-rail__btn:focus-visible {
  outline: 2px solid var(--rail-fill);
  outline-offset: 2px;
}
.ad-rail__fill {
  position: absolute;
  right: 0;
  bottom: 0;
  left: 0;
  border-radius: 999px;
  background: var(--rail-fill);
  transition: height 120ms linear;
}

/* ---------- 入场动画（激活时播放） ---------- */
@keyframes adRevealIn {
  from {
    opacity: 0;
    transform: translate3d(0, 20px, 0);
    filter: blur(6px);
  }
  to {
    opacity: 1;
    transform: none;
    filter: none;
  }
}
@keyframes adHeroArtIn {
  from {
    opacity: 0;
    transform: translate3d(0, 30px, 0) scale(0.965);
  }
  to {
    opacity: 1;
    transform: none;
  }
}
@keyframes adHeroFloat {
  0%, 100% { transform: translateY(0); }
  50% { transform: translateY(-6px); }
}
@keyframes adShine {
  0% { background-position: 140% 0; }
  100% { background-position: -40% 0; }
}
@keyframes adScrollLine {
  0% { opacity: 0; transform: translateY(-18px); }
  25% { opacity: 1; }
  100% { opacity: 0; transform: translateY(48px); }
}

.ad-slide.is-active .ad-reveal {
  animation: adRevealIn 0.72s cubic-bezier(0.22, 1, 0.36, 1) both;
  animation-delay: var(--d, 0ms);
}

.ad-shine {
  --shine-base: var(--ad-text-3);
  --shine-highlight: var(--ad-accent);
  display: inline-block;
  background-image: linear-gradient(
    105deg,
    var(--shine-base) 0%,
    var(--shine-base) 38%,
    var(--shine-highlight) 50%,
    var(--shine-base) 62%,
    var(--shine-base) 100%
  );
  background-size: 220% 100%;
  background-position: 50% 0;
  -webkit-background-clip: text;
  background-clip: text;
  color: transparent;
  -webkit-text-fill-color: transparent;
}
.ad-slide.is-active .ad-shine {
  animation: adShine 4.6s linear infinite;
}
.ad-hero .ad-shine,
.ad-sec--dark .ad-shine {
  --shine-base: rgba(241, 244, 250, 0.58);
  --shine-highlight: #a9c4ff;
}

/* ---------- 共用 ---------- */
.ad-eyebrow {
  position: relative;
  display: block;
  margin: 0 0 clamp(10px, 1.8vh, 16px);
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
  margin: 0 0 clamp(18px, 3.4vh, 44px);
}
.ad-head__title {
  margin: 0;
  font-size: clamp(26px, min(3.1vw, 4.4vh), 44px);
  line-height: 1.1;
  font-weight: 500;
  letter-spacing: -0.028em;
  color: var(--ad-text-1);
  text-wrap: balance;
}
.ad-count {
  margin-right: 0.06em;
}
.ad-head__lead {
  max-width: 640px;
  margin: clamp(8px, 1.6vh, 16px) 0 0;
  font-size: clamp(13.5px, min(1.2vw, 1.9vh), 16.5px);
  line-height: 1.62;
  color: var(--ad-text-2);
}

.ad-actions {
  display: flex;
  flex-wrap: wrap;
  gap: 10px;
  margin-top: clamp(16px, 3.2vh, 28px);
}

.ad-more {
  margin: clamp(10px, 2.4vh, 30px) 0 0;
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
  --ad-text-1: #f5f7fb;
  --ad-text-2: rgba(241, 244, 250, 0.74);
  --ad-text-3: rgba(241, 244, 250, 0.52);
  --ad-line: rgba(255, 255, 255, 0.12);
  --ad-line-strong: rgba(255, 255, 255, 0.28);
  --ad-accent: #7aa2ff;
  align-items: stretch;
  padding: 0;
  overflow: hidden;
  background: #090b11;
  color: #f5f7fb;
}
.ad-slide.ad-hero {
  padding: 0;
}
.ad-hero .ad-wrap {
  position: relative;
  z-index: 1;
  display: flex;
}
.ad-hero__fx {
  position: absolute;
  inset: 0;
  z-index: 0;
  overflow: hidden;
  pointer-events: none;
}
.ad-hero__fx::after {
  content: '';
  position: absolute;
  inset: 0;
  background:
    radial-gradient(62% 86% at 16% 42%, rgba(9, 11, 17, 0.9), rgba(9, 11, 17, 0.34) 58%, transparent 76%),
    linear-gradient(180deg, rgba(9, 11, 17, 0.5) 0%, transparent 24%, transparent 76%, rgba(9, 11, 17, 0.75) 100%);
  pointer-events: none;
}
.ad-hero__grid {
  display: grid;
  flex: 1;
  width: 100%;
  grid-template-columns: minmax(0, 1fr);
  align-items: center;
}
/* 文案叠在大图的左半边上，用暗色渐变托住可读性 */
.ad-hero__copy {
  position: relative;
  z-index: 3;
  grid-area: 1 / 1;
  align-self: start;
  width: 48%;
  max-width: 560px;
  padding-top: calc(var(--ad-nav) + clamp(10px, 2.4vh, 26px));
}
.ad-hero__title {
  margin: 0;
  font-size: clamp(32px, min(4.05vw, 6.2vh), 58px);
  line-height: 1.06;
  font-weight: 500;
  letter-spacing: -0.04em;
  color: var(--ad-text-1);
  text-wrap: balance;
}
.ad-hero__lead {
  max-width: 420px;
  margin: clamp(12px, 2.2vh, 22px) 0 0;
  font-size: clamp(14px, min(1.25vw, 1.95vh), 16.5px);
  line-height: 1.66;
  color: var(--ad-text-2);
  text-wrap: pretty;
}
.ad-hero__facts {
  display: flex;
  flex-wrap: wrap;
  gap: 6px 20px;
  margin: clamp(14px, 2.6vh, 26px) 0 0;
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
  position: relative;
  z-index: 1;
  grid-area: 1 / 1;
  justify-self: end;
  align-self: end;
  width: 84%;
  border-radius: 14px 14px 0 0;
  box-shadow: 0 30px 90px -40px rgba(59, 130, 246, 0.5);
}
.ad-hero__art::after {
  content: '';
  position: absolute;
  inset: 0;
  z-index: 2;
  border-radius: 14px 14px 0 0;
  background:
    linear-gradient(
      90deg,
      #090b11 0%,
      rgba(9, 11, 17, 0.95) 12%,
      rgba(9, 11, 17, 0.85) 18%,
      rgba(9, 11, 17, 0.55) 26%,
      rgba(9, 11, 17, 0.28) 32%,
      rgba(9, 11, 17, 0.06) 40%,
      transparent 48%
    ),
    linear-gradient(180deg, transparent 84%, rgba(9, 11, 17, 0.3) 94%, rgba(9, 11, 17, 0.85) 100%);
  pointer-events: none;
}
.ad-slide.is-active .ad-hero__art {
  animation:
    adHeroArtIn 0.95s cubic-bezier(0.22, 1, 0.36, 1) 0.24s both,
    adHeroFloat 7.5s 1.5s ease-in-out infinite;
}
/* 截图上透明留白裁掉，只显示窗口上半部分（原图 opaque 区域约 100/80 到 2100/1680） */
.ad-hero__shot {
  position: relative;
  display: block;
  aspect-ratio: 2.15 / 1;
  margin: 0;
  overflow: hidden;
  border-radius: 14px 14px 0 0;
}
.ad-hero__shot img {
  position: absolute;
  top: -8.6%;
  left: -5%;
  display: block;
  width: 110%;
  height: auto;
  max-width: none;
  border-radius: 0;
}
.ad-hero .ad-btn--primary {
  background: #1a5ce0;
  color: #ffffff;
}
.ad-hero .ad-btn--primary:hover {
  background: #2c6bf0;
}
.ad-hero .ad-btn--ghost {
  border-color: rgba(255, 255, 255, 0.24);
  background: rgba(255, 255, 255, 0.04);
  color: #f5f7fb;
  backdrop-filter: blur(6px);
}
.ad-hero .ad-btn--ghost:hover {
  border-color: rgba(255, 255, 255, 0.52);
  background: rgba(255, 255, 255, 0.09);
}
.ad-btn--glow {
  position: relative;
  overflow: hidden;
}
.ad-btn--glow::after {
  content: '';
  position: absolute;
  top: 0;
  left: -120%;
  width: 70%;
  height: 100%;
  background: linear-gradient(100deg, transparent, rgba(255, 255, 255, 0.34), transparent);
  transform: skewX(-18deg);
  pointer-events: none;
}
.ad-btn--glow:hover::after {
  animation: adBtnSheen 0.75s ease;
}
@keyframes adBtnSheen {
  from { left: -120%; }
  to { left: 150%; }
}
.ad-hero__scroll {
  position: absolute;
  left: max(var(--ad-gut), calc((100% - 1280px) / 2));
  right: auto;
  bottom: clamp(12px, 2.4vh, 24px);
  z-index: 2;
  display: inline-flex;
  align-items: center;
  gap: 10px;
  padding: 6px 0;
  border: 0;
  background: transparent;
  color: rgba(241, 244, 250, 0.52);
  font-family: var(--ad-font-mono);
  font-size: 11px;
  letter-spacing: 0.08em;
  cursor: pointer;
  transition: color 180ms ease;
}
.ad-hero__scroll:hover {
  color: rgba(241, 244, 250, 0.9);
}
.ad-hero__scroll-line {
  position: relative;
  display: block;
  width: 1px;
  height: 34px;
  overflow: hidden;
  background: rgba(255, 255, 255, 0.16);
}
.ad-hero__scroll-line::after {
  content: '';
  position: absolute;
  top: 0;
  left: 0;
  width: 1px;
  height: 16px;
  background: #7aa2ff;
  animation: adScrollLine 2.2s ease-in-out infinite;
}

/* ---------- 支持的应用 ---------- */
.ad-sec {
  background: var(--ad-surface);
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
  gap: clamp(8px, 1.2vw, 16px);
  margin: 0;
  padding: 0;
  list-style: none;
}
.ad-agents > li {
  display: flex;
}
.ad-agent {
  display: flex;
  flex-direction: column;
  align-items: center;
  gap: clamp(6px, 1.2vh, 12px);
  width: 100%;
  height: 100%;
  padding: clamp(10px, 1.9vh, 20px) 8px clamp(8px, 1.5vh, 16px);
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
  --agent-icon-size: clamp(42px, min(4.6vw, 7.2vh), 64px);
  flex: none;
  border-radius: 12px;
  border: 1px solid var(--ad-line);
  transition: transform 180ms ease;
}
.ad-agent:hover .ad-agent__icon {
  transform: scale(1.06) rotate(-2deg);
}
.ad-agent__name {
  font-size: clamp(11.5px, 1.45vh, 13.5px);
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
.ad-slide.is-active .ad-agent__caps i.is-on {
  animation: capPulse 2.4s ease-in-out infinite;
  animation-delay: calc(var(--d, 0ms) * 0.2);
}
@keyframes capPulse {
  0%, 100% { box-shadow: 0 0 0 0 transparent; }
  50% { box-shadow: 0 0 0 3px rgba(26, 92, 224, 0.14); }
}

.ad-legend {
  display: flex;
  flex-wrap: wrap;
  gap: 8px 20px;
  align-items: center;
  margin-top: clamp(10px, 2vh, 22px);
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
  gap: clamp(12px, 1.6vw, 20px);
}
.ad-shape {
  position: relative;
  display: flex;
  flex-direction: column;
  padding: clamp(16px, 2.6vh, 30px) clamp(18px, 2.4vw, 32px);
  border: 1px solid var(--ad-line);
  border-radius: 16px;
  background: var(--ad-surface);
  overflow: hidden;
  transition: transform 180ms ease, border-color 180ms ease, box-shadow 180ms ease;
}
.ad-shape::before {
  content: '';
  position: absolute;
  inset: 0;
  border-radius: inherit;
  background: radial-gradient(420px circle at var(--mx, 50%) var(--my, 0%), rgba(26, 92, 224, 0.1), transparent 62%);
  opacity: 0;
  pointer-events: none;
  transition: opacity 240ms ease;
}
.ad-shape:hover {
  transform: translateY(-2px);
  border-color: var(--ad-line-strong);
  box-shadow: 0 18px 40px -30px rgba(20, 21, 26, 0.5);
}
.ad-shape:hover::before {
  opacity: 1;
}
.ad-shape > * {
  position: relative;
}
.ad-art {
  display: flex;
  flex-direction: column;
  align-items: center;
  justify-content: center;
  gap: 10px;
  height: clamp(108px, 16.5vh, 148px);
  margin-bottom: clamp(12px, 2vh, 22px);
  border-radius: 11px;
  background: var(--ad-surface-2);
  overflow: hidden;
}
.ad-art--shot {
  position: relative;
  height: clamp(120px, 21vh, 230px);
}
.ad-art--shot::after {
  content: '';
  position: absolute;
  inset: auto 0 0;
  height: 28px;
  background: linear-gradient(to bottom, transparent, var(--ad-surface-2));
  pointer-events: none;
}
.ad-slide.is-active .ad-art--shot img {
  animation: adArtZoom 1.4s cubic-bezier(0.22, 1, 0.36, 1) both;
  animation-delay: 0.25s;
}
@keyframes adArtZoom {
  from { transform: scale(1.06); }
  to { transform: scale(1); }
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
.ad-shape__head {
  display: flex;
  flex-wrap: wrap;
  align-items: baseline;
  justify-content: space-between;
  gap: 8px 12px;
}
.ad-shape__title {
  margin: 0;
  font-size: clamp(18px, min(1.6vw, 2.4vh), 24px);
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
  margin: clamp(6px, 1.3vh, 12px) 0 0;
  font-size: clamp(13.5px, min(1.15vw, 1.8vh), 15.5px);
  line-height: 1.6;
  color: var(--ad-text-2);
}
.ad-specs {
  margin: clamp(10px, 2vh, 20px) 0 0;
  border-top: 1px solid var(--ad-line);
}
.ad-specs__row {
  display: grid;
  grid-template-columns: 76px minmax(0, 1fr);
  gap: 16px;
  padding: clamp(6px, 1.2vh, 11px) 0;
  border-bottom: 1px solid var(--ad-line);
  font-size: clamp(12.5px, 1.6vh, 13.5px);
}
.ad-specs dt { color: var(--ad-text-3); }
.ad-specs dd { margin: 0; color: var(--ad-text-1); }
.ad-shape__fit {
  margin: clamp(8px, 1.6vh, 16px) 0 0;
  font-size: clamp(12px, 1.55vh, 13.5px);
  line-height: 1.6;
  color: var(--ad-text-2);
}

/* ---------- 本地网关 ---------- */
.ad-gateway {
  display: flex;
  flex-direction: column;
  gap: clamp(12px, 2.6vh, 32px);
}
.ad-gateway__top {
  display: grid;
  grid-template-columns: repeat(2, minmax(0, 1fr));
  align-items: center;
  gap: clamp(16px, 3vw, 40px);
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
  margin: clamp(8px, 1.6vh, 16px) 0 0;
  font-size: clamp(13.5px, min(1.2vw, 1.9vh), 16.5px);
  line-height: 1.62;
  color: var(--band-ink-2);
  text-wrap: pretty;
}
.ad-gateway__list {
  display: grid;
  gap: clamp(5px, 1.1vh, 10px);
  margin: clamp(10px, 2vh, 22px) 0 0;
  padding: 0;
  list-style: none;
}
.ad-gateway__list li {
  position: relative;
  padding-left: 0;
  font-size: clamp(12.5px, 1.7vh, 14.5px);
  line-height: 1.5;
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
  gap: clamp(10px, 2vw, 24px);
  margin: 0;
  padding: 0;
  list-style: none;
}
.ad-life__item {
  padding-top: clamp(8px, 1.6vh, 18px);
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
  font-size: clamp(14px, 1.85vh, 16px);
  font-weight: 600;
  color: var(--band-ink);
}
.ad-life__desc {
  margin: 4px 0 0;
  font-size: clamp(11.5px, 1.55vh, 13.5px);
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
  gap: clamp(10px, 2.1vh, 26px);
}
.ad-privacy__head {
  display: grid;
  grid-template-columns: repeat(2, minmax(0, 1fr));
  align-items: center;
  gap: clamp(12px, 2vw, 24px);
}
.ad-path {
  width: 100%;
  margin: 0;
  justify-self: stretch;
  text-align: right;
  font-family: var(--ad-font-mono);
  font-size: clamp(28px, min(4vw, 5.6vh), 54px);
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
  padding: clamp(4px, 0.8vh, 10px) 0 clamp(2px, 0.5vh, 6px);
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
.ad-slide.is-active .ad-files__lock {
  animation: adLockGlow 3.2s ease-in-out infinite;
}
@keyframes adLockGlow {
  0%, 100% { box-shadow: 0 0 0 0 transparent; }
  50% { box-shadow: 0 0 0 4px rgba(26, 92, 224, 0.1); }
}
.ad-files__list {
  display: grid;
  grid-template-columns: repeat(2, minmax(0, 1fr));
  gap: 0 40px;
  margin: 0;
  padding: clamp(2px, 0.5vh, 6px) 0;
  list-style: none;
}
.ad-files__list li {
  display: flex;
  align-items: center;
  justify-content: space-between;
  gap: 16px;
  padding: clamp(6px, 1.25vh, 10px) 0;
  border-bottom: 1px solid var(--ad-line);
  font-size: clamp(11.5px, 1.55vh, 12.5px);
  transition: background-color 180ms ease, padding 180ms ease;
}
.ad-files__list li:hover {
  padding-left: 4px;
  background: linear-gradient(90deg, var(--ad-accent-soft, rgba(26, 92, 224, 0.06)), transparent 70%);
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
.ad-privacy__body {
  display: flex;
  flex-direction: column;
  gap: clamp(12px, 2.4vh, 28px);
}
.ad-privacy__list {
  display: grid;
  grid-template-columns: repeat(3, minmax(0, 1fr));
  gap: clamp(16px, 2.4vw, 32px);
  margin: 0;
  padding: 0;
  list-style: none;
}
.ad-privacy__item {
  padding-top: clamp(8px, 1.6vh, 16px);
  border-top: 1px solid var(--ad-line);
}
.ad-privacy__title {
  margin: 0;
  font-size: clamp(17px, min(1.6vw, 2.7vh), 24px);
  font-weight: 600;
  line-height: 1.3;
  color: var(--ad-text-1);
}
.ad-privacy__desc {
  margin: clamp(4px, 0.9vh, 8px) 0 0;
  font-size: clamp(12.5px, 1.7vh, 14.5px);
  line-height: 1.6;
  color: var(--ad-text-2);
}
.ad-privacy__foot {
  display: flex;
  flex-wrap: wrap;
  align-items: center;
  justify-content: space-between;
  gap: 12px 20px;
}
.ad-privacy__note {
  max-width: 760px;
  margin: 0;
  font-size: clamp(12px, 1.6vh, 14px);
  line-height: 1.65;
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
  align-items: stretch;
  padding-bottom: clamp(16px, 3vh, 32px);
  border-top: 1px solid var(--ad-line);
  background: var(--ad-surface);
}
.ad-close__inner {
  display: flex;
  flex-direction: column;
  justify-content: flex-start;
  gap: 0;
}
.ad-close__cta {
  display: flex;
  flex-wrap: wrap;
  align-items: flex-end;
  justify-content: space-between;
  gap: clamp(16px, 3vw, 32px);
  margin-top: auto;
  margin-bottom: auto;
  padding: clamp(12px, 4vh, 40px) 0;
}
.ad-close__brand {
  display: inline-block;
  margin: 0 0 clamp(6px, 1.4vh, 16px);
  font-size: clamp(48px, min(11.5vw, 16vh), 160px);
  line-height: 0.95;
  font-weight: 600;
  letter-spacing: -0.055em;
  color: var(--ad-text-1);
}
.ad-close__title {
  margin: 0;
  font-size: clamp(28px, min(4vw, 5.8vh), 54px);
  line-height: 1.06;
  font-weight: 500;
  letter-spacing: -0.032em;
  color: var(--ad-text-1);
  text-wrap: balance;
}
.ad-close__lead {
  max-width: 560px;
  margin: clamp(8px, 1.6vh, 16px) 0 0;
  font-size: clamp(14px, 1.9vh, 16px);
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
  padding-top: clamp(14px, 2.4vh, 24px);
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
  position: relative;
  font-size: 13px;
  color: var(--ad-text-2);
  text-decoration: none;
}
.ad-footer__links a::after {
  content: '';
  position: absolute;
  right: 0;
  bottom: -2px;
  left: 0;
  height: 1px;
  background: var(--ad-accent);
  transform: scaleX(0);
  transform-origin: left;
  transition: transform 180ms ease;
}
.ad-footer__links a:hover {
  color: var(--ad-text-1);
}
.ad-footer__links a:hover::after {
  transform: scaleX(1);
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
@media (max-width: 960px) {
  .ad-hero__grid {
    display: flex;
    flex-direction: column;
    align-items: stretch;
    gap: clamp(10px, 2vh, 22px);
  }
  .ad-hero__copy {
    align-self: stretch;
    width: 100%;
    max-width: 640px;
    margin-top: auto;
    margin-bottom: auto;
    padding-top: 0;
  }
  .ad-hero__art {
    width: 100%;
    align-self: stretch;
  }
  .ad-hero__art::after {
    background: linear-gradient(180deg, transparent 80%, rgba(9, 11, 17, 0.3) 94%, rgba(9, 11, 17, 0.85) 100%);
  }
  .ad-hero__scroll {
    display: none;
  }
}

@media (max-width: 860px) {
  .ad-deck {
    scroll-snap-type: y proximity;
  }
  .ad-slide {
    padding: clamp(20px, 3.4vh, 44px) 0;
  }
  .ad-hero {
    padding-top: clamp(16px, 3vh, 36px);
  }
  .ad-hero__copy {
    max-width: 640px;
  }
  .ad-close__cta {
    align-items: flex-start;
    flex-direction: column;
  }
  .ad-head {
    margin-bottom: clamp(14px, 2.8vh, 32px);
  }
  .ad-privacy__head {
    grid-template-columns: minmax(0, 1fr);
    align-items: start;
  }
  .ad-path {
    text-align: left;
  }
  .ad-life {
    grid-template-columns: repeat(2, minmax(0, 1fr));
  }
}

@media (max-width: 900px) {
  .ad-landing {
    --ad-gut: clamp(32px, 5vw, 48px);
  }
  .ad-agents {
    grid-template-columns: repeat(5, minmax(0, 1fr));
  }
  .ad-rail {
    right: 4px;
  }
  .ad-rail__btn {
    width: 26px;
    height: 30px;
  }
  .ad-rail__btn.is-current {
    height: 40px;
  }
  .ad-rail__dot {
    width: 9px;
    height: 9px;
  }
  .ad-rail__btn.is-current .ad-rail__dot {
    height: 34px;
  }
}

@media (max-width: 680px) {
  .ad-shapes {
    grid-template-columns: minmax(0, 1fr);
  }
  .ad-gateway__top {
    grid-template-columns: minmax(0, 1fr);
    gap: clamp(12px, 2.4vh, 24px);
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
    gap: clamp(8px, 1.8vh, 18px);
  }
  .ad-privacy__foot {
    flex-direction: column;
    align-items: flex-start;
    gap: clamp(8px, 1.6vh, 16px);
  }
}

@media (max-width: 600px) {
  .ad-slide {
    padding: 14px 0;
  }
  /* 首屏：双按钮同排，给窗口与留白让位 */
  .ad-hero {
    padding-top: 10px;
    padding-bottom: 16px;
  }
  .ad-hero__grid {
    gap: 8px;
  }
  .ad-hero__title {
    font-size: clamp(26px, min(8.6vw, 5.2vh), 36px);
    letter-spacing: -0.03em;
  }
  .ad-hero__lead {
    margin-top: 10px;
    font-size: 12.5px;
    line-height: 1.55;
  }
  .ad-hero__art {
    width: 100%;
  }
  .ad-hero__shot {
    aspect-ratio: 1.85 / 1;
  }
  .ad-hero__shot img {
    top: -7.4%;
  }
  .ad-actions {
    display: grid;
    grid-template-columns: repeat(2, minmax(0, 1fr));
    gap: 6px;
    width: 100%;
    margin-top: 12px;
  }
  .ad-actions .ad-btn {
    width: 100%;
    min-width: 0;
    padding: 0 8px;
    justify-content: center;
    font-size: 12px;
    white-space: nowrap;
  }
  .ad-head {
    margin-bottom: 14px;
  }
  .ad-head__lead {
    margin-top: 8px;
    font-size: 12.5px;
    line-height: 1.55;
  }
  /* 应用网格：一行三个，高度按内容收紧 */
  .ad-agents {
    grid-template-columns: repeat(3, minmax(0, 1fr));
    gap: 6px;
  }
  .ad-agent {
    padding: 7px 4px 6px;
    gap: 4px;
  }
  .ad-agent__icon {
    --agent-icon-size: 36px;
  }
  .ad-agent__name {
    font-size: 11px;
    line-height: 1.25;
  }
  .ad-agent__caps {
    gap: 3px;
  }
  .ad-agent__caps i {
    width: 4px;
    height: 4px;
  }
  .ad-legend {
    gap: 4px 12px;
    margin-top: 10px;
    font-size: 11px;
    line-height: 1.45;
  }
  /* 两种装法：手机改成小图在右的横向卡片，规格三列并排，次要的适配说明隐藏 */
  .ad-shape {
    display: grid;
    grid-template-columns: minmax(0, 1fr) 96px;
    grid-template-areas:
      'head art'
      'desc art'
      'specs specs';
    gap: 4px 12px;
    padding: 12px;
  }
  .ad-shape > .ad-art,
  .ad-shape > .ad-art--shot {
    grid-area: art;
    align-self: start;
    width: 100%;
    height: 78px;
    margin-bottom: 0;
  }
  .ad-shape__head {
    grid-area: head;
    gap: 2px 6px;
  }
  .ad-shape__title {
    font-size: 15px;
  }
  .ad-shape__badge {
    font-size: 10px;
  }
  .ad-shape__desc {
    grid-area: desc;
    margin-top: 2px;
    font-size: 11.5px;
    line-height: 1.45;
  }
  .ad-specs {
    grid-area: specs;
    display: grid;
    grid-template-columns: repeat(3, minmax(0, 1fr));
    gap: 6px;
    margin-top: 6px;
    padding-top: 6px;
  }
  .ad-specs__row {
    display: flex;
    flex-direction: column;
    gap: 2px;
    padding: 0;
    border-bottom: 0;
    font-size: 10.5px;
    line-height: 1.35;
  }
  .ad-specs dt {
    font-size: 9.5px;
  }
  .ad-shape__fit {
    display: none;
  }
  /* 本地网关：步骤两列，文字与示意图更紧凑 */
  .ad-gateway {
    gap: 8px;
  }
  .ad-gateway .ad-head__title {
    font-size: clamp(22px, 5.6vw, 30px);
  }
  .ad-gateway__top {
    gap: 8px;
  }
  .ad-gateway__lead {
    margin-top: 5px;
    font-size: 11.5px;
    line-height: 1.45;
  }
  .ad-gateway__list {
    gap: 3px;
    margin-top: 6px;
  }
  .ad-gateway__list li {
    font-size: 11px;
    line-height: 1.4;
  }
  .ad-gateway__list li::before {
    left: -10px;
    width: 4px;
    height: 4px;
  }
  .ad-life {
    grid-template-columns: repeat(2, minmax(0, 1fr));
    gap: 8px 12px;
  }
  .ad-life__item {
    padding-top: 4px;
  }
  .ad-life__n {
    font-size: 10px;
  }
  .ad-life__title {
    margin-top: 2px;
    font-size: 12.5px;
  }
  .ad-life__desc {
    margin-top: 2px;
    font-size: 10px;
    line-height: 1.35;
  }
  .ad-gateway__more {
    margin-top: 0;
  }
  /* 隐私：文件列表与三条说明收紧 */
  .ad-privacy {
    gap: 8px;
  }
  .ad-privacy__head {
    gap: 4px;
  }
  .ad-path {
    font-size: clamp(22px, 7.4vw, 32px);
  }
  .ad-files__bar {
    padding: 2px 0 4px;
  }
  .ad-files__list li {
    gap: 8px;
    padding: 5px 0;
    font-size: 11px;
  }
  .ad-files__list code {
    font-size: 11px;
  }
  .ad-privacy__body {
    gap: 10px;
  }
  .ad-privacy__list {
    gap: 8px;
  }
  .ad-privacy__item {
    padding-top: 6px;
  }
  .ad-privacy__title {
    font-size: 15px;
  }
  .ad-privacy__desc {
    margin-top: 3px;
    font-size: 12px;
    line-height: 1.5;
  }
  .ad-privacy__foot {
    gap: 8px;
  }
  .ad-privacy__note {
    font-size: 11.5px;
    line-height: 1.5;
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
}

@media (max-width: 600px) and (max-height: 740px) {
  .ad-slide {
    padding: 8px 0;
  }
  .ad-eyebrow {
    margin-bottom: 8px;
  }
  .ad-head {
    margin-bottom: 10px;
  }
  .ad-head__title {
    font-size: 22px;
  }
  .ad-head__lead {
    margin-top: 6px;
    font-size: 10.5px;
    line-height: 1.45;
  }
  .ad-hero {
    padding-top: 6px;
    padding-bottom: 10px;
  }
  .ad-hero__title {
    font-size: clamp(21px, 6.8vw, 28px);
  }
  .ad-hero__lead {
    margin-top: 8px;
    font-size: 11px;
    line-height: 1.45;
  }
  .ad-hero__facts {
    gap: 4px 12px;
    margin-top: 8px;
    font-size: 11px;
  }
  .ad-actions {
    margin-top: 8px;
  }
  .ad-agents {
    gap: 4px;
  }
  .ad-agent {
    padding: 3px 2px;
    gap: 2px;
  }
  .ad-agent__icon {
    --agent-icon-size: 24px;
  }
  .ad-agent__name {
    font-size: 9px;
    line-height: 1.15;
  }
  .ad-agent__caps {
    gap: 2px;
  }
  .ad-agent__caps i {
    width: 3px;
    height: 3px;
  }
  .ad-legend {
    margin-top: 6px;
    font-size: 10px;
  }
  .ad-more {
    margin-top: 6px;
  }
  .ad-shape {
    padding: 10px;
  }
  .ad-shape > .ad-art,
  .ad-shape > .ad-art--shot {
    height: 58px;
  }
  .ad-shape__title {
    font-size: 14px;
  }
  .ad-shape__desc {
    font-size: 10.5px;
  }
  .ad-specs {
    margin-top: 4px;
    padding-top: 4px;
  }
  .ad-specs__row {
    font-size: 9.5px;
  }
  .ad-specs dt {
    font-size: 9px;
  }
  .ad-gateway {
    gap: 6px;
  }
  .ad-gateway .ad-head__title {
    font-size: 19px;
  }
  .ad-gateway__top {
    gap: 6px;
  }
  .ad-gateway__lead {
    font-size: 10px;
    line-height: 1.4;
  }
  .ad-gateway__list {
    display: none;
  }
  .ad-life__title {
    font-size: 11px;
  }
  .ad-life__desc {
    font-size: 9px;
  }
  .ad-privacy {
    gap: 6px;
  }
  .ad-privacy__head {
    gap: 2px;
  }
  .ad-path {
    font-size: clamp(20px, 6.2vw, 26px);
  }
  .ad-files__list li {
    padding: 3px 0;
    font-size: 10px;
  }
  .ad-files__list code {
    font-size: 10px;
  }
  .ad-privacy__body {
    gap: 8px;
  }
  .ad-privacy__list {
    gap: 6px;
  }
  .ad-privacy__item {
    padding-top: 4px;
  }
  .ad-privacy__title {
    font-size: 13.5px;
  }
  .ad-privacy__title {
    font-size: 13px;
  }
  .ad-privacy__desc {
    font-size: 10.5px;
    line-height: 1.35;
  }
  .ad-privacy__note {
    display: none;
  }
  .ad-privacy__foot {
    align-items: stretch;
  }
  .ad-close__title {
    font-size: clamp(24px, 7.4vw, 34px);
  }
  .ad-close__lead {
    font-size: 12px;
    line-height: 1.5;
  }
  .ad-close__cta {
    gap: 10px;
    padding: 8px 0;
  }
  .ad-footer {
    gap: 6px 16px;
    padding-top: 8px;
  }
  .ad-footer__links a {
    font-size: 12px;
  }
}

@media (max-width: 380px) {
  .ad-shape {
    grid-template-columns: minmax(0, 1fr) 84px;
    gap: 4px 10px;
    padding: 10px;
  }
  .ad-shape > .ad-art,
  .ad-shape > .ad-art--shot {
    height: 68px;
  }
  .ad-agents {
    gap: 5px;
  }
  .ad-agent {
    padding: 5px 3px;
    gap: 3px;
  }
  .ad-agent__icon {
    --agent-icon-size: 32px;
  }
  .ad-agent__name {
    font-size: 10.5px;
  }
  .ad-head__lead {
    font-size: 11.5px;
  }
  .ad-legend {
    font-size: 10.5px;
  }
  .ad-gateway {
    gap: 8px;
  }
  .ad-gateway__lead {
    font-size: 11.5px;
  }
  .ad-gateway__list li {
    font-size: 11px;
  }
  .ad-life {
    gap: 6px 10px;
  }
  .ad-life__item {
    padding-top: 4px;
  }
  .ad-life__desc {
    font-size: 10px;
  }
}

@media (max-height: 740px) and (min-width: 861px) {
  .ad-slide {
    padding: 12px 0;
  }
  .ad-slide.ad-hero {
    padding: 0;
  }
  .ad-hero__facts {
    margin-top: 10px;
  }
  .ad-shapes .ad-art--shot {
    height: 118px;
  }
  .ad-head__lead {
    font-size: 12.5px;
  }
}

@media (max-width: 380px) and (max-height: 680px) {
  .ad-slide {
    padding: 6px 0;
  }
  .ad-eyebrow {
    margin-bottom: 4px;
  }
  .ad-head__lead {
    font-size: 10px;
    line-height: 1.4;
  }
  .ad-hero {
    padding-top: 4px;
    padding-bottom: 8px;
  }
  .ad-hero__title {
    font-size: clamp(19px, 6.4vw, 24px);
  }
  .ad-hero__lead {
    font-size: 10.5px;
    line-height: 1.4;
  }
  .ad-agents {
    gap: 3px;
  }
  .ad-agent {
    padding: 4px 2px;
    gap: 2px;
  }
  .ad-agent__icon {
    --agent-icon-size: 24px;
  }
  .ad-agent__name {
    font-size: 9px;
    line-height: 1.15;
  }
  .ad-legend {
    display: none;
  }
}

@media (prefers-reduced-motion: reduce) {
  .ad-deck {
    scroll-behavior: auto;
  }
  .ad-slide.is-active .ad-reveal,
  .ad-slide.is-active .ad-hero__art,
  .ad-slide.is-active .ad-shine,
  .ad-slide.is-active .ad-art--shot img,
  .ad-slide.is-active .ad-agent__caps i.is-on,
  .ad-slide.is-active .ad-files__lock,
  .ad-btn--glow:hover::after,
  .ad-hero__scroll-line::after {
    animation: none !important;
  }
  .ad-shine {
    background: none;
    color: var(--shine-base);
    -webkit-text-fill-color: currentColor;
  }
  .ad-agent,
  .ad-agent__icon,
  .ad-shape,
  .ad-shape::before,
  .ad-btn,
  .ad-rail__btn,
  .ad-rail__dot,
  .ad-rail__fill,
  .ad-footer__links a::after {
    transition: none;
  }
  .ad-agent:hover,
  .ad-agent:hover .ad-agent__icon,
  .ad-shape:hover,
  .ad-btn:hover,
  .ad-btn:active {
    transform: none;
  }
}
</style>
