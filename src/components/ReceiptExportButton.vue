<script setup>
// 导出小票按钮：通用统计页与网关共用同一入口样式（高光按钮 + 打印图标）
import { useI18n } from "vue-i18n";
import { PrintIcon } from "tdesign-icons-vue-next";
import SpecularButton from "./SpecularButton.vue";

const { t } = useI18n();
const emit = defineEmits(["click"]);
</script>

<template>
  <SpecularButton
    size="xs"
    class="receipt-export-button"
    :radius="6"
    tint="#1f2228"
    :tint-opacity="0.94"
    :blur="6"
    text-color="#f8f8f5"
    line-color="#ffffff"
    base-color="#a8adb6"
    :intensity="1.15"
    :idle-intensity="0.45"
    :shine-size="8"
    :shine-fade="28"
    :thickness="1.1"
    :proximity="220"
    @click="emit('click')"
  >
    <PrintIcon class="receipt-export-button-icon" />
    <span>{{ t("commonApp.autoRoute.exportReceipt") }}</span>
  </SpecularButton>
</template>

<style>
.receipt-export-button { font-weight: 500; letter-spacing: 0.01em; }
.receipt-export-button-icon { flex: 0 0 auto; width: 14px; height: 14px; font-size: 14px; }
</style>
