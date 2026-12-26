<script setup>
/**
 * 数字计数。参考 Vue Bits 的 CountUp，用 rAF 自己实现，不引入 motion-v。
 * 未激活时显示终值（SSR / 无 JS 时内容正确），进入页面时从 0 跑到终值。
 */
import { onBeforeUnmount, ref, watch } from 'vue'

const props = defineProps({
  to: { type: Number, required: true },
  from: { type: Number, default: 0 },
  duration: { type: Number, default: 1200 },
  play: { type: Boolean, default: false },
})

const value = ref(props.to)
let frame = 0

const prefersReduced = () =>
  typeof window !== 'undefined' && window.matchMedia?.('(prefers-reduced-motion: reduce)').matches

const stop = () => {
  if (frame) cancelAnimationFrame(frame)
  frame = 0
}

const run = () => {
  stop()
  if (prefersReduced()) {
    value.value = props.to
    return
  }
  value.value = props.from
  const start = performance.now()
  const span = Math.max(1, props.duration)
  const tick = (now) => {
    const t = Math.min(1, (now - start) / span)
    const eased = t === 1 ? 1 : 1 - Math.pow(2, -10 * t)
    value.value = Math.round(props.from + (props.to - props.from) * eased)
    if (t < 1) frame = requestAnimationFrame(tick)
    else frame = 0
  }
  frame = requestAnimationFrame(tick)
}

watch(
  () => props.play,
  (playing) => {
    if (playing) run()
    else {
      stop()
      value.value = props.to
    }
  },
  { immediate: true },
)

onBeforeUnmount(stop)
</script>

<template>
  <span class="countup">
    <span aria-hidden="true">{{ value }}</span>
    <span class="countup__sr">{{ to }}</span>
  </span>
</template>

<style scoped>
.countup {
  display: inline-block;
  font-variant-numeric: tabular-nums;
}

.countup__sr {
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
</style>
