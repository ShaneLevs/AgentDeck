<script setup>
/**
 * 落地页首屏里的产品窗口。
 *
 * 用 HTML/CSS 复刻桌面版的「配置切换」界面：左侧 agent 栏（真实应用图标），
 * 右侧供应商列表与模型字段。它不是截图，所以图标与文字在任何倍率下都清晰；
 * 也不参与主题切换，固定用应用自己的浅色界面。
 */
import { withBase } from 'vitepress'
import { agents } from '../content.js'
import AgentIcon from './AgentIcon.vue'

defineProps({
  app: { type: Object, required: true },
})

const asset = (path) => withBase('/' + path)
</script>

<template>
  <div class="appwin" role="img" :aria-label="`${app.panelTitle} · ${app.panelSub}`">
    <div class="appwin__chrome">
      <span class="appwin__lights" aria-hidden="true">
        <i /><i /><i />
      </span>
      <span class="appwin__title">{{ app.windowTitle }}</span>
      <span class="appwin__tabs">
        <span v-for="(tab, i) in app.tabs" :key="tab" :class="{ 'is-active': i === 0 }">{{ tab }}</span>
      </span>
      <span class="appwin__badge">{{ app.status }}</span>
    </div>

    <div class="appwin__body">
      <aside class="appwin__rail" aria-hidden="true">
        <div
          v-for="(agent, i) in agents"
          :key="agent.id"
          class="appwin__agent"
          :class="{ 'is-active': i === 0 }"
        >
          <AgentIcon :src="asset(agent.icon)" :size="18" :alt="agent.name" />
          <span>{{ agent.name }}</span>
        </div>
      </aside>

      <div class="appwin__main">
        <header class="appwin__head">
          <div>
            <div class="appwin__name">{{ app.panelTitle }}</div>
            <p class="appwin__sub">{{ app.panelSub }}</p>
          </div>
          <span class="appwin__seg">
            <span v-for="(seg, i) in app.segments" :key="seg" :class="{ 'is-active': i === 0 }">{{ seg }}</span>
          </span>
        </header>

        <div class="appwin__rows">
          <div
            v-for="row in app.providers"
            :key="row.name"
            class="appwin__row"
            :class="{ 'is-current': row.current }"
          >
            <span class="appwin__row-name">{{ row.name }}</span>
            <code class="appwin__row-model">{{ row.model }}</code>
            <span v-if="row.tag" class="appwin__row-tag">{{ row.tag }}</span>
          </div>
        </div>

        <div class="appwin__fields">
          <div v-for="field in app.fields" :key="field.label" class="appwin__field">
            <span class="appwin__label">{{ field.label }}</span>
            <span class="appwin__value" :class="{ 'is-mono': field.label.includes('Key') }">
              {{ field.value }}
              <i v-if="field.select" aria-hidden="true">⌄</i>
            </span>
          </div>
        </div>

        <p class="appwin__foot">{{ app.footer }}</p>
      </div>
    </div>
  </div>
</template>

<style scoped>
.appwin {
  width: 100%;
  border-radius: 14px;
  border: 1px solid #d9d9d4;
  background: #ffffff;
  color: #17181c;
  box-shadow:
    0 1px 0 rgba(255, 255, 255, 0.8) inset,
    0 24px 60px -28px rgba(20, 21, 26, 0.35),
    0 8px 24px -16px rgba(20, 21, 26, 0.24);
  overflow: hidden;
  font-family: var(--ad-font-display);
}

.appwin__chrome {
  display: flex;
  align-items: center;
  gap: 12px;
  padding: 0 14px;
  height: 42px;
  border-bottom: 1px solid #e7e7e2;
  background: #fafaf8;
}

.appwin__lights {
  display: inline-flex;
  gap: 5px;
}
.appwin__lights i {
  width: 9px;
  height: 9px;
  border-radius: 50%;
  background: #d8d8d2;
}
.appwin__lights i:nth-child(1) { background: #ff6159; }
.appwin__lights i:nth-child(2) { background: #ffbd2e; }
.appwin__lights i:nth-child(3) { background: #28c941; }

.appwin__title {
  font-size: 11.5px;
  font-weight: 600;
  color: #6b6c72;
  letter-spacing: 0.01em;
}

.appwin__tabs {
  display: inline-flex;
  gap: 2px;
  margin-left: 8px;
}
.appwin__tabs span {
  padding: 4px 8px;
  border-radius: 6px;
  font-size: 11px;
  color: #6b6c72;
}
.appwin__tabs span.is-active {
  background: #ffffff;
  color: #17181c;
  box-shadow: 0 0 0 1px #e3e3de;
}

.appwin__badge {
  margin-left: auto;
  padding: 3px 8px;
  border-radius: 999px;
  background: #eef3ff;
  color: #1a5ce0;
  font-size: 10.5px;
  font-weight: 600;
  white-space: nowrap;
}

.appwin__body {
  display: grid;
  grid-template-columns: 152px minmax(0, 1fr);
  min-height: 420px;
}

.appwin__rail {
  border-right: 1px solid #eceae4;
  background: #f7f7f4;
  padding: 10px 8px;
  display: flex;
  flex-direction: column;
  gap: 1px;
  overflow: hidden;
}

.appwin__agent {
  display: flex;
  align-items: center;
  gap: 7px;
  padding: 4px 6px;
  border-radius: 6px;
  font-size: 10.5px;
  color: #63646a;
  white-space: nowrap;
}
.appwin__agent span:last-child {
  overflow: hidden;
  text-overflow: ellipsis;
}
.appwin__agent.is-active {
  background: #ffffff;
  color: #17181c;
  font-weight: 600;
  box-shadow: 0 0 0 1px #e3e3de;
}

.appwin__main {
  padding: 16px 18px 14px;
  display: flex;
  flex-direction: column;
  gap: 12px;
  min-width: 0;
}

.appwin__head {
  display: flex;
  align-items: flex-start;
  justify-content: space-between;
  gap: 12px;
}

.appwin__name {
  margin: 0;
  font-size: 14px;
  font-weight: 650;
  letter-spacing: -0.01em;
}
.appwin__sub {
  margin: 2px 0 0;
  font-size: 10.5px;
  color: #66676d;
}

.appwin__seg {
  display: inline-flex;
  padding: 2px;
  border-radius: 7px;
  background: #f0f0ec;
  gap: 2px;
}
.appwin__seg span {
  padding: 3px 8px;
  border-radius: 5px;
  font-size: 10px;
  color: #6b6c72;
}
.appwin__seg span.is-active {
  background: #ffffff;
  color: #17181c;
  box-shadow: 0 1px 2px rgba(0, 0, 0, 0.06);
}

.appwin__rows {
  display: flex;
  flex-direction: column;
  border: 1px solid #ecebe6;
  border-radius: 9px;
  overflow: hidden;
}

.appwin__row {
  display: flex;
  align-items: center;
  gap: 10px;
  padding: 8px 10px;
  font-size: 10.5px;
  border-bottom: 1px solid #f0efe9;
  background: #ffffff;
}
.appwin__row:last-child { border-bottom: 0; }
.appwin__row.is-current { background: #fbfcfe; }
.appwin__row-name {
  font-weight: 500;
  color: #2a2b30;
  white-space: nowrap;
}
.appwin__row-model {
  margin-left: auto;
  font-family: var(--ad-font-mono);
  font-size: 10px;
  color: #6f7077;
  overflow: hidden;
  text-overflow: ellipsis;
}
.appwin__row-tag {
  padding: 1px 6px;
  border-radius: 999px;
  background: #eef3ff;
  color: #1a5ce0;
  font-size: 9.5px;
  font-weight: 600;
}

.appwin__fields {
  display: grid;
  gap: 8px;
}

.appwin__field {
  display: grid;
  gap: 3px;
}
.appwin__label {
  font-size: 9.5px;
  font-weight: 600;
  letter-spacing: 0.02em;
  color: #66676d;
}
.appwin__value {
  display: flex;
  align-items: center;
  justify-content: space-between;
  gap: 8px;
  padding: 6px 9px;
  border: 1px solid #e6e5e0;
  border-radius: 7px;
  background: #ffffff;
  font-size: 10.5px;
  color: #2a2b30;
  overflow: hidden;
  text-overflow: ellipsis;
  white-space: nowrap;
}
.appwin__value.is-mono {
  font-family: var(--ad-font-mono);
  font-size: 10px;
}
.appwin__value i {
  font-style: normal;
  color: #a0a1a6;
}

.appwin__foot {
  margin: auto 0 0;
  padding-top: 4px;
  font-family: var(--ad-font-mono);
  font-size: 9.5px;
  color: #66676d;
  white-space: nowrap;
  overflow: hidden;
  text-overflow: ellipsis;
}

@media (max-width: 960px) {
  .appwin__fields,
  .appwin__foot {
    display: none;
  }
  .appwin__body {
    grid-template-columns: minmax(0, 1fr);
    min-height: 0;
  }
  .appwin__rail {
    display: none;
  }
}

@media (max-width: 720px) {
  .appwin__tabs { display: none; }
  .appwin__badge { margin-left: auto; }
}
</style>
