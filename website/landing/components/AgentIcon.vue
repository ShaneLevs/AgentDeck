<script setup>
import { computed } from 'vue'

// Agent 图标统一容器：白色圆角底板 + 居中图标区，图标区边长为底板的 80%。
// 不传 size 时填满父容器（首屏环形图标由上层控制尺寸）。
const props = defineProps({
  src: { type: String, required: true },
  size: { type: Number, default: 0 },
  alt: { type: String, default: '' },
})

const style = computed(() =>
  props.size
    ? { width: `${props.size}px`, height: `${props.size}px` }
    : { width: '100%', height: '100%' },
)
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
  border-radius: 22%;
  background: #fff;
  overflow: hidden;
}

.agent-icon__img {
  display: block;
  width: 80%;
  height: 80%;
  object-fit: contain;
}
</style>
