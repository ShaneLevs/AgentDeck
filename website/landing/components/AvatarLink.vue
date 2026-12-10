<script setup>
/**
 * 作者头像：顶栏与页脚共用。点击跳到个人主页。
 * 头像文件放在 public/icons/，按 base 前缀拼路径，部署到子路径也能加载。
 *
 * 外框固定 44×44，满足手机上的触控尺寸；可见头像由 size 控制。
 */
import { computed } from 'vue'
import { useData, withBase } from 'vitepress'

defineProps({
  size: { type: Number, default: 26 },
})

const { lang } = useData()
const label = computed(() =>
  String(lang.value || '').startsWith('en') ? "ShaneLevs's homepage" : 'ShaneLevs 的主页',
)
const src = withBase('/icons/avatar-shanelevs.png')
</script>

<template>
  <a
    class="ad-avatar"
    href="https://shanelevs.github.io/"
    target="_blank"
    rel="noreferrer"
    :aria-label="label"
    :title="label"
    :style="{ '--ad-avatar-size': size + 'px' }"
  >
    <img :src="src" alt="" :width="size" :height="size" loading="lazy" decoding="async" />
  </a>
</template>

<style scoped>
.ad-avatar {
  display: inline-flex;
  align-items: center;
  justify-content: center;
  flex: none;
  width: 44px;
  height: 44px;
  border-radius: 50%;
  text-decoration: none;
}
.ad-avatar img {
  display: block;
  width: var(--ad-avatar-size);
  height: var(--ad-avatar-size);
  border-radius: 50%;
  object-fit: cover;
  box-shadow: 0 0 0 1px var(--vp-c-divider);
  transition: transform 160ms ease, box-shadow 160ms ease;
}
.ad-avatar:hover img {
  transform: translateY(-1px);
  box-shadow: 0 0 0 2px var(--vp-c-brand-1);
}
.ad-avatar:focus-visible {
  outline: 2px solid var(--vp-c-brand-1);
  outline-offset: 1px;
}
@media (prefers-reduced-motion: reduce) {
  .ad-avatar img {
    transition: none;
  }
  .ad-avatar:hover img {
    transform: none;
  }
}
</style>
