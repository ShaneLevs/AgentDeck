<script setup>
/**
 * 逐字/逐行入场文字。参考 Vue Bits 的 SplitText（rise 效果）用 CSS 重写：
 * 每个字符包在 overflow:hidden 的行内，激活时自下而上浮起。
 * 不引入 GSAP，SSR 输出完整文字（视觉分行用 aria-hidden，读屏读整句）。
 */
import { computed } from 'vue'

const props = defineProps({
  tag: { type: String, default: 'h1' },
  id: { type: String, default: undefined },
  lines: { type: Array, required: true },
  active: { type: Boolean, default: false },
  delay: { type: Number, default: 0 },
  step: { type: Number, default: 18 },
})

const rows = computed(() => {
  let offset = 0
  return props.lines.map((line, lineIndex) => {
    const chars = Array.from(line).map((char) => {
      const item = {
        char: char === ' ' ? '\u00A0' : char,
        delay: props.delay + offset * props.step,
      }
      offset += 1
      return item
    })
    return { lineIndex, chars }
  })
})

const srText = computed(() => props.lines.join(' '))
</script>

<template>
  <component :is="tag" :id="id" class="split" :class="{ 'is-playing': active }">
    <span class="split__sr">{{ srText }}</span>
    <span v-for="row in rows" :key="row.lineIndex" class="split__line" aria-hidden="true">
      <span
        v-for="(item, index) in row.chars"
        :key="index"
        class="split__char"
        :style="{ '--char-delay': item.delay + 'ms' }"
      >{{ item.char }}</span>
    </span>
  </component>
</template>

<style scoped>
.split {
  margin: 0;
}

.split__sr {
  position: absolute;
  width: 1px;
  height: 1px;
  padding: 0;
  margin: -1px;
  overflow: hidden;
  clip: rect(0, 0, 0, 0);
  white-space: nowrap;
  border: 0;
}

.split__line {
  display: block;
  overflow: hidden;
  padding-bottom: 0.1em;
  margin-bottom: -0.1em;
}

.split__char {
  display: inline-block;
  white-space: pre;
  opacity: 1;
}

.split.is-playing .split__char {
  animation: splitRise 0.82s cubic-bezier(0.22, 1, 0.36, 1) both;
  animation-delay: var(--char-delay, 0ms);
}

@keyframes splitRise {
  from {
    opacity: 0;
    transform: translate3d(0, 0.92em, 0) rotate(4deg);
    filter: blur(4px);
  }
  to {
    opacity: 1;
    transform: none;
    filter: none;
  }
}

@media (prefers-reduced-motion: reduce) {
  .split.is-playing .split__char {
    opacity: 1 !important;
    transform: none !important;
    filter: none !important;
    animation: none !important;
  }
  .split__line {
    overflow: visible;
  }
}
</style>
