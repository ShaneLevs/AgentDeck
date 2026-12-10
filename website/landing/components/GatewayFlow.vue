<script setup>
/**
 * 本地网关的静态示意：左侧三个 CLI，中间网关，右侧上游服务。
 *
 * 版式是「排版式连线」而不是发光卡片：只有 1px 细线、mono 端口和一处强调色，
 * 不使用投影、发光或虚线框——那类装饰会让整块看起来像自动生成的示意图。
 */
import { withBase } from 'vitepress'
import AgentIcon from './AgentIcon.vue'

defineProps({
  diagram: { type: Object, required: true },
  icons: { type: Object, default: () => ({}) },
})

const asset = (path) => withBase('/' + path)
</script>

<template>
  <figure
    class="flow"
    role="img"
    :aria-label="`${diagram.label}: ${diagram.clients.join(', ')} → ${diagram.node.name} → ${diagram.upstreams.join(', ')}`"
  >
    <figcaption class="flow__cap">
      <span class="flow__label">{{ diagram.label }}</span>
      <code class="flow__addr">{{ diagram.node.port }}</code>
    </figcaption>

    <div class="flow__body">
      <ul class="flow__list">
        <li v-for="name in diagram.clients" :key="name">
          <AgentIcon
            v-if="icons[name]"
            class="flow__icon"
            :src="asset(icons[name])"
            :size="18"
            :alt="name"
          />
          <span>{{ name }}</span>
        </li>
      </ul>

      <span class="flow__link" aria-hidden="true" />

      <div class="flow__hub">
        <img
          class="flow__logo"
          :src="asset('icons/logo.svg')"
          alt=""
          width="24"
          height="24"
          loading="lazy"
          decoding="async"
        />
        <span class="flow__name">{{ diagram.node.name }}</span>
        <span class="flow__protocols">{{ diagram.protocols.join(' · ') }}</span>
      </div>

      <span class="flow__link" aria-hidden="true" />

      <ul class="flow__list flow__list--out">
        <li v-for="name in diagram.upstreams" :key="name">{{ name }}</li>
      </ul>
    </div>
  </figure>
</template>

<style scoped>
.flow {
  --flow-line: var(--band-line);
  --flow-line-2: var(--band-line-2);
  --flow-ink: var(--band-ink);
  --flow-ink-2: var(--band-ink-2);
  --flow-ink-3: var(--band-ink-3);
  --flow-accent: var(--band-accent);
  width: 100%;
  margin: 0;
}

.flow__cap {
  display: flex;
  align-items: baseline;
  justify-content: space-between;
  gap: 16px;
  padding-bottom: 12px;
  border-bottom: 1px solid var(--flow-line);
}

.flow__label {
  font-size: 12px;
  font-weight: 600;
  letter-spacing: 0.01em;
  color: var(--flow-ink-3);
}

.flow__addr {
  font-family: var(--ad-font-mono);
  font-size: 12px;
  color: var(--flow-ink-2);
}

.flow__body {
  display: grid;
  grid-template-columns: auto 48px auto 48px auto;
  align-items: center;
  justify-content: space-between;
  gap: 0;
  padding: 4px 0;
}

.flow__list {
  display: flex;
  flex-direction: column;
  margin: 0;
  padding: 0;
  list-style: none;
}

.flow__list li {
  display: flex;
  align-items: center;
  gap: 10px;
  padding: 10px 0;
  white-space: nowrap;
  border-bottom: 1px solid var(--flow-line);
  font-size: 14px;
  line-height: 1.3;
  color: var(--flow-ink);
}

.flow__list li:last-child {
  border-bottom: 0;
}

.flow__list--out li {
  justify-content: flex-end;
  color: var(--flow-ink-2);
}

.flow__icon {
  flex: none;
  border-radius: 5px;
}

/* 连线：一条 1px 细线 + 端点箭头，不做发光或虚线 */
.flow__link {
  position: relative;
  height: 1px;
  background: var(--flow-line-2);
}

.flow__link::after {
  content: '';
  position: absolute;
  top: -3px;
  right: 0;
  width: 7px;
  height: 7px;
  border-top: 1px solid var(--flow-line-2);
  border-right: 1px solid var(--flow-line-2);
  transform: rotate(45deg);
}

.flow__hub {
  display: flex;
  flex-direction: column;
  align-items: center;
  gap: 6px;
  padding: 0 8px;
  text-align: center;
}

.flow__logo {
  display: block;
  width: 24px;
  height: 24px;
}

.flow__name {
  font-size: 15px;
  font-weight: 600;
  letter-spacing: -0.01em;
  color: var(--flow-ink);
}

.flow__protocols {
  max-width: 240px;
  font-size: 11px;
  line-height: 1.5;
  color: var(--flow-ink-3);
}

@media (max-width: 860px) {
  .flow__body {
    grid-template-columns: minmax(0, 1fr);
    justify-items: stretch;
    gap: 0;
  }
  .flow__list li {
    justify-content: center;
  }
  .flow__list--out li {
    justify-content: center;
  }
  .flow__link {
    width: 1px;
    height: 28px;
    justify-self: center;
    background: var(--flow-line-2);
  }
  .flow__link::after {
    top: auto;
    bottom: 0;
    right: -3px;
    transform: rotate(135deg);
  }
  .flow__hub {
    padding: 16px 0;
  }
}
</style>
