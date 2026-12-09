<script setup>
import { computed } from "vue";

// Agent 图标统一容器：白色圆角底板 + 居中图标区，图标区边长为底板的 80%。
// 各 Agent 的 SVG 只保留图形本身，底板在明暗两套主题下都由这里提供。
const props = defineProps({
  src: { type: String, required: true },
  // 底板边长（正方形）
  size: { type: Number, default: 20 },
  alt: { type: String, default: "" },
});

const style = computed(() => ({
  width: `${props.size}px`,
  height: `${props.size}px`,
}));
</script>

<template>
  <span class="agent-icon" :style="style">
    <img class="agent-icon__img" :src="src" :alt="alt" />
  </span>
</template>

<style scoped>
.agent-icon {
  display: inline-flex;
  align-items: center;
  justify-content: center;
  flex: none;
  box-sizing: border-box;
  /* 与原有应用图标观感一致的圆角比例 */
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
