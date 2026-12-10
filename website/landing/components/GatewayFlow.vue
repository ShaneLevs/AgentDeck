<script setup>
/**
 * 本地网关的静态示意：左侧是三个 CLI，中间是网关节点，右侧是上游服务。
 * 连线上的小点是纯装饰（循环 3s），减少动态效果时停住。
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
  <div class="flow" role="img" :aria-label="`${diagram.label}: ${diagram.clients.join(', ')} → ${diagram.node.name} → ${diagram.upstreams.join(', ')}`">
    <p class="flow__label">{{ diagram.label }}</p>

    <div class="flow__grid">
      <div class="flow__col flow__col--clients">
        <div v-for="name in diagram.clients" :key="name" class="flow__chip">
          <AgentIcon
            v-if="icons[name]"
            class="flow__icon"
            :src="asset(icons[name])"
            :size="20"
            :alt="name"
          />
          <span>{{ name }}</span>
        </div>
      </div>

      <div class="flow__pipes" aria-hidden="true">
        <span v-for="n in diagram.clients.length" :key="'l' + n" class="flow__pipe"><i /></span>
      </div>

      <div class="flow__node">
        <img class="flow__logo" :src="asset('icons/logo.svg')" alt="" width="34" height="34" loading="lazy" decoding="async" />
        <span class="flow__node-name">{{ diagram.node.name }}</span>
        <code class="flow__port">{{ diagram.node.port }}</code>
        <span class="flow__protocols">
          <span v-for="p in diagram.protocols" :key="p">{{ p }}</span>
        </span>
      </div>

      <div class="flow__pipes" aria-hidden="true">
        <span v-for="n in diagram.upstreams.length" :key="'r' + n" class="flow__pipe"><i /></span>
      </div>

      <div class="flow__col flow__col--upstreams">
        <div v-for="name in diagram.upstreams" :key="name" class="flow__chip flow__chip--up">
          <span>{{ name }}</span>
        </div>
      </div>
    </div>
  </div>
</template>

<style scoped>
.flow {
  --flow-line: rgba(255, 255, 255, 0.24);
  width: 100%;
}

.flow__label {
  margin: 0 0 20px;
  font-size: 12px;
  font-weight: 600;
  letter-spacing: 0.02em;
  color: rgba(255, 255, 255, 0.52);
}

.flow__grid {
  display: grid;
  grid-template-columns: minmax(0, 1fr) 56px auto 56px minmax(0, 1fr);
  align-items: center;
  gap: 0;
  width: 100%;
}

.flow__col {
  display: flex;
  flex-direction: column;
  gap: 16px;
}

.flow__chip {
  display: flex;
  align-items: center;
  gap: 10px;
  padding: 11px 14px;
  border-radius: 10px;
  border: 1px solid rgba(255, 255, 255, 0.16);
  background: rgba(255, 255, 255, 0.07);
  color: #f2f4f8;
  font-size: 14px;
  font-weight: 500;
  white-space: nowrap;
}

.flow__chip--up {
  justify-content: flex-end;
  background: transparent;
  border-style: dashed;
  color: #c4c8d1;
}

.flow__icon {
  flex: none;
  border-radius: 6px;
  overflow: hidden;
}

.flow__pipes {
  display: flex;
  flex-direction: column;
  gap: 16px;
  justify-content: space-around;
  height: 100%;
}

.flow__pipe {
  position: relative;
  display: block;
  height: 1px;
  margin: 25px 0;
  background: var(--flow-line);
  overflow: hidden;
}

.flow__pipe i {
  position: absolute;
  top: -1.5px;
  left: 0;
  width: 4px;
  height: 4px;
  border-radius: 50%;
  background: #7aa7ff;
  box-shadow: 0 0 8px 1px rgba(122, 167, 255, 0.7);
  animation: flowPulse 3s linear infinite;
}

.flow__pipe:nth-child(2) i { animation-delay: 1s; }
.flow__pipe:nth-child(3) i { animation-delay: 2s; }

@keyframes flowPulse {
  from { transform: translateX(-6px); }
  to { transform: translateX(60px); }
}

.flow__node {
  display: flex;
  flex-direction: column;
  align-items: center;
  gap: 7px;
  padding: 24px 26px;
  border-radius: 14px;
  background: rgba(122, 167, 255, 0.12);
  border: 1px solid rgba(122, 167, 255, 0.36);
  box-shadow: 0 0 60px -18px rgba(122, 167, 255, 0.55);
  text-align: center;
  white-space: nowrap;
}

.flow__logo {
  display: block;
  width: 34px;
  height: 34px;
}

.flow__node-name {
  font-size: 15px;
  font-weight: 600;
  color: #f5f7fb;
}

.flow__port {
  font-family: var(--ad-font-mono);
  font-size: 11.5px;
  color: #a8bde2;
}

.flow__protocols {
  display: flex;
  flex-wrap: wrap;
  justify-content: center;
  gap: 6px;
  margin-top: 8px;
  max-width: 230px;
}
.flow__protocols span {
  padding: 3px 8px;
  border-radius: 999px;
  background: rgba(255, 255, 255, 0.06);
  font-size: 10.5px;
  color: #b9c6de;
}

@media (max-width: 860px) {
  .flow__grid {
    grid-template-columns: minmax(0, 1fr);
    gap: 16px;
    justify-items: center;
  }
  .flow__col {
    flex-direction: row;
    flex-wrap: wrap;
    justify-content: center;
    gap: 8px;
  }
  .flow__pipes { display: none; }
  .flow__node { order: -1; }
  .flow__label { text-align: center; }
  .flow__chip--up { background: rgba(255, 255, 255, 0.07); border-style: solid; }
}

@media (prefers-reduced-motion: reduce) {
  .flow__pipe i { animation: none; left: 50%; transform: translateX(-50%); }
}
</style>
