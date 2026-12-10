<script setup>
import { computed } from 'vue'

/**
 * Agent 图标统一容器：白色圆角底板 + 居中图标区。
 *
 * 尺寸走 CSS 变量而不是内联 width/height：内联值会盖掉调用方（如支持的应用网格）的类名尺寸，
 * 造成图标框变成矩形、卡片高度不齐。现在只写内联变量，调用方用 `--agent-icon-size` 定尺寸、
 * 用 `--agent-icon-scale` 做光学补偿（见 content.js 的 scale 说明）。
 */
const props = defineProps({
  src: { type: String, required: true },
  size: { type: Number, default: 0 },
  scale: { type: Number, default: 1 },
  alt: { type: String, default: '' },
})

const style = computed(() => {
  const vars = {}
  if (props.size > 0) vars['--agent-icon-size'] = `${props.size}px`
  if (props.scale > 0 && props.scale !== 1) vars['--agent-icon-scale'] = String(props.scale)
  return Object.keys(vars).length ? vars : undefined
})
</script>

<template>
  <span class="agent-icon" :style="style">
    <img class="agent-icon__img" :src="src" :alt="alt" width="64" height="64" loading="lazy" decoding="async" />
  </span>
</template>

<style scoped>
.agent-icon {
  display: inline-flex;
  align-items: center;
  justify-content: center;
  box-sizing: border-box;
  width: var(--agent-icon-size, 100%);
  height: var(--agent-icon-size, 100%);
  aspect-ratio: 1;
  border-radius: 22%;
  background: #fff;
  overflow: hidden;
}

.agent-icon__img {
  display: block;
  width: 80%;
  height: 80%;
  object-fit: contain;
  transform: scale(var(--agent-icon-scale, 1));
  transform-origin: center;
}
</style>
