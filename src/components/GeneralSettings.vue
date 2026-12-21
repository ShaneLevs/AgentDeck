<script setup>
import { computed, onMounted, onUnmounted, ref, watch } from 'vue'
import { useI18n } from 'vue-i18n'
import { Select, Option, RadioGroup, RadioButton, Switch, MessagePlugin, Dialog, Button } from 'tdesign-vue-next'
import { useLocale } from '../composables/useLocale'
import { useAppearance } from '../composables/useAppearance'
import { useUnitFormat } from '../composables/useUnitFormat'
import { catalogVersion, pullLatestModelCatalog } from '../utils/modelCatalogState'

// 设置弹窗「通用」页签：语言 + 主题模式 + 统计单位 + 模型数据 + 订阅 Cookie 授权 + uTools 跨设备同步 + 深色背景特效
const { t, locale } = useI18n()
const isDesktop = document.documentElement.classList.contains('is-desktop')
const SYNC_STATUS_EVENT = 'agentdeck:utools-sync-status'
const { preference, setPreference } = useLocale()
const { themeMode, setThemeMode, backgroundEffect, setBackgroundEffect } = useAppearance()
const { unitMode, setUnitMode } = useUnitFormat()

const subscriptionConsent = ref(false)
const subscriptionConsentAnswered = ref(false)
const subscriptionConsentSaving = ref(false)
const showSubscriptionPrivacy = ref(false)
let consentRequestId = 0

const loadSubscriptionConsent = () => {
  const requestId = ++consentRequestId
  try {
    const state = window.services?.getSubscriptionConsent?.() || {}
    if (requestId === consentRequestId) subscriptionConsent.value = !!state.enabled
    if (requestId === consentRequestId) subscriptionConsentAnswered.value = !!state.answered
  } catch (e) {
    if (requestId === consentRequestId) subscriptionConsent.value = false
    if (requestId === consentRequestId) subscriptionConsentAnswered.value = false
  }
}

const acceptSubscriptionConsent = async () => {
  const requestId = ++consentRequestId
  subscriptionConsentSaving.value = true
  try {
    // 启用以会由 preload 弹出原生确认框说明目标站点与用途，页面不能直接伪造授权
    const state = (await window.services?.requestSubscriptionConsent?.()) || {
      enabled: false,
      answered: subscriptionConsentAnswered.value,
    }
    if (requestId === consentRequestId) subscriptionConsent.value = !!state.enabled
    if (requestId === consentRequestId) subscriptionConsentAnswered.value = !!state.answered
    showSubscriptionPrivacy.value = false
    window.dispatchEvent(new CustomEvent('agentdeck:subscription-consent-changed', { detail: state }))
  } catch (e) {
    if (requestId === consentRequestId) subscriptionConsent.value = false
    MessagePlugin.error(e.message || t('common.saveFailed'))
  } finally {
    subscriptionConsentSaving.value = false
  }
}

const declineSubscriptionConsent = async () => {
  const requestId = ++consentRequestId
  subscriptionConsentSaving.value = true
  try {
    const state = (await window.services?.revokeSubscriptionConsent?.()) || { enabled: false, answered: true }
    if (requestId === consentRequestId) subscriptionConsent.value = false
    if (requestId === consentRequestId) subscriptionConsentAnswered.value = true
    showSubscriptionPrivacy.value = false
    window.dispatchEvent(new CustomEvent('agentdeck:subscription-consent-changed', { detail: state }))
  } catch (e) {
    if (requestId === consentRequestId) subscriptionConsent.value = false
    MessagePlugin.error(e.message || t('common.saveFailed'))
  } finally {
    subscriptionConsentSaving.value = false
  }
}

const toggleSubscriptionConsent = (value) => {
  if (!value) {
    declineSubscriptionConsent()
    return
  }
  if (!subscriptionConsentAnswered.value) {
    showSubscriptionPrivacy.value = true
    return
  }
  acceptSubscriptionConsent()
}

// 模型数据：上次成功拉取时间 + 手动立即拉取（模型预设与品牌图标来自 models.dev）
const catalogFetchedAt = ref(0)
const catalogBusy = ref(false)

const formatCatalogTime = (ts) =>
  new Intl.DateTimeFormat(locale.value === 'en-US' ? 'en-US' : 'zh-CN', {
    dateStyle: 'medium',
    timeStyle: 'short',
  }).format(new Date(ts))

const catalogStatusText = () => {
  if (catalogBusy.value) return t('settings.modelCatalog.updating')
  return catalogFetchedAt.value
    ? t('settings.modelCatalog.lastUpdated', { time: formatCatalogTime(catalogFetchedAt.value) })
    : t('settings.modelCatalog.neverUpdated')
}

const loadCatalogStatus = async () => {
  try {
    const status = await window.services?.getModelCatalogStatus?.()
    catalogFetchedAt.value = (status && status.fetchedAt) || 0
  } catch (e) {
    catalogFetchedAt.value = 0
  }
}

// 打开设置时若从未拉到过模型数据，静默补拉一次（不弹成功提示，避免自动行为打扰）。
const ensureCatalog = async () => {
  if (catalogBusy.value || catalogFetchedAt.value) return
  catalogBusy.value = true
  try {
    const status = await pullLatestModelCatalog()
    catalogFetchedAt.value = (status && status.fetchedAt) || catalogFetchedAt.value
  } catch (e) {
    // 失败保持「尚未更新」，启动时的强制拉取和手动按钮仍可重试
  } finally {
    catalogBusy.value = false
  }
}

const handleCatalogRefresh = async () => {
  if (catalogBusy.value) return
  catalogBusy.value = true
  try {
    const status = await pullLatestModelCatalog()
    catalogFetchedAt.value = (status && status.fetchedAt) || catalogFetchedAt.value
    MessagePlugin.success(t('settings.modelCatalog.updated'))
  } catch (e) {
    MessagePlugin.error(t('settings.modelCatalog.failed'))
  } finally {
    catalogBusy.value = false
  }
}

// 启动/后台拉取完成后同步上次更新时间（catalogVersion 在灌入新数据时递增）。
watch(catalogVersion, loadCatalogStatus)

// uTools 跨设备同步：轮询只读检查，手动同步按钮才会写宿主同步库
const syncStatus = ref(null)
const syncBusy = ref(false)
const syncStateText = () => {
  const state = syncStatus.value?.state || 'unavailable'
  const keys = {
    synced: 'settings.utoolsSync.stateSynced',
    pendingPush: 'settings.utoolsSync.statePendingPush',
    pendingPull: 'settings.utoolsSync.statePendingPull',
    conflict: 'settings.utoolsSync.stateConflict',
    cloudPending: 'settings.utoolsSync.stateCloudPending',
    unavailable: 'settings.utoolsSync.stateUnavailable',
  }
  return t(keys[state] || keys.unavailable)
}
const loadSyncStatus = () => {
  if (isDesktop) return
  try {
    syncStatus.value = window.services?.getUtoolsSyncStatus?.() || null
  } catch (e) {
    syncStatus.value = null
  }
}
const handleManualSync = async () => {
  if (syncBusy.value) return
  syncBusy.value = true
  try {
    const status = await window.services?.syncUtoolsNow?.()
    syncStatus.value = status || window.services?.getUtoolsSyncStatus?.() || null
    if (status && status.state === 'synced') {
      MessagePlugin.success(t('settings.utoolsSync.syncedToast'))
    } else {
      MessagePlugin.warning(t('settings.utoolsSync.pendingToast'))
    }
  } catch (e) {
    MessagePlugin.error(t('settings.utoolsSync.failedToast', { message: e.message || '' }))
  } finally {
    syncBusy.value = false
  }
}
const onSyncStatusEvent = (event) => {
  if (event && event.detail) syncStatus.value = event.detail
  else loadSyncStatus()
}

onMounted(() => {
  loadSubscriptionConsent()
  loadCatalogStatus().then(ensureCatalog)
  loadSyncStatus()
  window.addEventListener('agentdeck:subscription-consent-changed', loadSubscriptionConsent)
  window.addEventListener('focus', loadSubscriptionConsent)
  window.addEventListener(SYNC_STATUS_EVENT, onSyncStatusEvent)
  window.addEventListener('focus', loadSyncStatus)
})

onUnmounted(() => {
  window.removeEventListener('agentdeck:subscription-consent-changed', loadSubscriptionConsent)
  window.removeEventListener('focus', loadSubscriptionConsent)
  window.removeEventListener(SYNC_STATUS_EVENT, onSyncStatusEvent)
  window.removeEventListener('focus', loadSyncStatus)
})

const languageOptions = computed(() => [
  { label: t('settings.language.system'), value: 'system' },
  { label: t('settings.language.zhCN'), value: 'zh-CN' },
  { label: t('settings.language.enUS'), value: 'en-US' },
])

const themeOptions = computed(() => [
  { label: t('appearance.theme.system'), value: 'system' },
  { label: t('appearance.theme.light'), value: 'light' },
  { label: t('appearance.theme.dark'), value: 'dark' },
])

const unitOptions = computed(() => [
  { label: t('settings.statsUnit.compact'), value: 'compact' },
  { label: t('settings.statsUnit.cn'), value: 'cn' },
])

// 六项：关闭 + 五种特效；说明放进每个下拉选项里（label 只用于输入框展示）
const backgroundOptions = computed(() => [
  {
    label: t('appearance.effects.none.name'),
    desc: t('appearance.effects.none.desc'),
    value: 'none',
  },
  {
    label: t('appearance.effects.prismatic.name'),
    desc: t('appearance.effects.prismatic.desc'),
    value: 'prismatic',
  },
  {
    label: t('appearance.effects.pixel.name'),
    desc: t('appearance.effects.pixel.desc'),
    value: 'pixel',
  },
  {
    label: t('appearance.effects.aurora.name'),
    desc: t('appearance.effects.aurora.desc'),
    value: 'aurora',
  },
  {
    label: t('appearance.effects.galaxy.name'),
    desc: t('appearance.effects.galaxy.desc'),
    value: 'galaxy',
  },
  {
    label: t('appearance.effects.snow.name'),
    desc: t('appearance.effects.snow.desc'),
    value: 'snow',
  },
])
</script>

<template>
  <div class="general-settings">
    <div class="settings-row">
      <div class="settings-label">
        <div class="settings-title">{{ t('settings.language.title') }}</div>
        <div class="settings-desc">{{ t('settings.language.desc') }}</div>
      </div>
      <Select
        class="settings-select"
        :value="preference"
        :options="languageOptions"
        @change="setPreference"
      />
    </div>

    <div class="settings-divider" />

    <div class="settings-row">
      <div class="settings-label">
        <div class="settings-title">{{ t('appearance.theme.title') }}</div>
        <div class="settings-desc">{{ t('appearance.theme.desc') }}</div>
      </div>
      <Select
        class="settings-select"
        :value="themeMode"
        :options="themeOptions"
        @change="setThemeMode"
      />
    </div>

    <div class="settings-divider" />

    <div class="settings-row">
      <div class="settings-label">
        <div class="settings-title">{{ t('settings.statsUnit.title') }}</div>
        <div class="settings-desc">{{ t('settings.statsUnit.desc') }}</div>
      </div>
      <RadioGroup
        class="settings-unit-radio"
        :value="unitMode"
        variant="default-filled"
        size="small"
        @change="setUnitMode"
      >
        <RadioButton v-for="opt in unitOptions" :key="opt.value" :value="opt.value">
          {{ opt.label }}
        </RadioButton>
      </RadioGroup>
    </div>

    <div class="settings-divider" />

    <div class="settings-row">
      <div class="settings-label">
        <div class="settings-title">{{ t('settings.modelCatalog.title') }}</div>
        <div class="settings-desc">{{ t('settings.modelCatalog.desc') }}</div>
      </div>
      <div class="settings-catalog">
        <div class="settings-catalog__status">{{ catalogStatusText() }}</div>
        <Button
          variant="outline"
          size="small"
          :loading="catalogBusy"
          @click="handleCatalogRefresh"
        >
          {{ t('settings.modelCatalog.refresh') }}
        </Button>
      </div>
    </div>

    <template v-if="!isDesktop">
      <div class="settings-divider" />

      <div class="settings-row">
        <div class="settings-label">
          <div class="settings-title">{{ t('settings.utoolsSync.title') }}</div>
          <div class="settings-desc">{{ t('settings.utoolsSync.desc') }}</div>
        </div>
        <div class="settings-catalog">
          <div class="settings-catalog__status">{{ syncStateText() }}</div>
          <Button
            variant="outline"
            size="small"
            :loading="syncBusy"
            @click="handleManualSync"
          >
            {{ t('settings.utoolsSync.sync') }}
          </Button>
        </div>
      </div>
    </template>

    <div class="settings-divider" />

    <div class="settings-row">
      <div class="settings-label">
        <div class="settings-title">{{ t('settings.subscriptionConsent.title') }}</div>
        <div class="settings-desc">{{ t('settings.subscriptionConsent.desc') }}</div>
      </div>
      <Switch
        :model-value="subscriptionConsent"
        :loading="subscriptionConsentSaving"
        @change="toggleSubscriptionConsent"
      />
    </div>

    <div class="settings-divider" />

    <div class="settings-row">
      <div class="settings-label">
        <div class="settings-title">{{ t('appearance.effects.title') }}</div>
        <div class="settings-desc">{{ t('appearance.effects.desc') }}</div>
      </div>
      <Select
        class="settings-select settings-select--effect"
        :value="backgroundEffect"
        :popup-props="{ overlayInnerStyle: { minWidth: '280px' } }"
        @change="setBackgroundEffect"
      >
        <Option
          v-for="opt in backgroundOptions"
          :key="opt.value"
          :value="opt.value"
          :label="opt.label"
        >
          <div class="effect-option">
            <div class="effect-option__name">{{ opt.label }}</div>
            <div class="effect-option__desc">{{ opt.desc }}</div>
          </div>
        </Option>
      </Select>
    </div>
    <Dialog
      v-model:visible="showSubscriptionPrivacy"
      :header="t('commonApp.subscription.privacyTitle')"
      width="560px"
      :footer="false"
    >
      <div class="subscription-privacy">
        <p>{{ t('commonApp.subscription.privacyIntro') }}</p>
        <p>{{ t('commonApp.subscription.privacyScope') }}</p>
        <p>{{ t('commonApp.subscription.privacyDestination') }}</p>
        <p>{{ t('commonApp.subscription.privacyDisable') }}</p>
        <div class="subscription-privacy-actions">
          <Button variant="outline" :loading="subscriptionConsentSaving" @click="declineSubscriptionConsent">
            {{ t('commonApp.subscription.privacyLater') }}
          </Button>
          <Button theme="primary" :loading="subscriptionConsentSaving" @click="acceptSubscriptionConsent">
            {{ t('commonApp.subscription.privacyAccept') }}
          </Button>
        </div>
      </div>
    </Dialog>
  </div>
</template>

<style scoped>
.settings-row {
  display: flex;
  align-items: center;
  justify-content: space-between;
  gap: 16px;
  padding: 4px 0;
}
.settings-label {
  flex: 1;
  min-width: 0;
}
.settings-title {
  font-size: 14px;
  font-weight: 500;
  color: var(--td-text-color-primary);
}
.settings-desc {
  font-size: 12px;
  color: var(--td-text-color-secondary);
  margin-top: 2px;
  line-height: 1.5;
}
.settings-select {
  width: 176px;
  flex-shrink: 0;
}
.settings-unit-radio {
  flex-shrink: 0;
}
.settings-catalog {
  display: flex;
  flex-direction: column;
  align-items: flex-end;
  gap: 6px;
  flex-shrink: 0;
}
.settings-catalog__status {
  font-size: 12px;
  line-height: 1.4;
  color: var(--td-text-color-secondary);
  text-align: right;
}
.settings-divider {
  height: 1px;
  background: var(--td-component-border);
  margin: 14px 0;
}
.settings-select--effect {
  width: 200px;
}
.effect-option {
  padding: 5px 0;
  white-space: normal;
}
.effect-option__name {
  font-size: 14px;
  color: var(--td-text-color-primary);
}
.effect-option__desc {
  font-size: 12px;
  color: var(--td-text-color-secondary);
  margin-top: 2px;
  line-height: 1.4;
  white-space: normal;
}
.subscription-privacy {
  display: flex;
  flex-direction: column;
  gap: 10px;
  color: var(--td-text-color-secondary);
  font-size: 13px;
  line-height: 1.65;
}
.subscription-privacy p {
  margin: 0;
}
.subscription-privacy-actions {
  display: flex;
  justify-content: flex-end;
  gap: 8px;
  margin-top: 6px;
}

/* Switch 暗色修复已收敛至 main.css 全局块（scoped 里写 :root 永不命中） */
</style>