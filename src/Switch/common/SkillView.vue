<script setup>

import { ref, onMounted, onBeforeUnmount, computed, nextTick } from "vue";
import { useI18n } from "vue-i18n";
import {
  Empty, Dialog, Button, MessagePlugin, Switch, Popconfirm, Space, Tag, Tooltip,
  Input, Checkbox, Popup,
} from "tdesign-vue-next";
import {
  DownloadIcon, DeleteIcon, RefreshIcon, FolderOpen1Icon, SettingIcon, AddIcon,
  EditIcon, CloseIcon, ChevronDownIcon, SearchIcon,
} from "tdesign-icons-vue-next";
import SkillInstallDialog from "../../components/SkillInstallDialog.vue";
import SkillCard from "../../components/SkillCard.vue";
import { usePageRefresh } from "../../composables/usePageRefresh";
import "./styles/SkillView.css";

const { t } = useI18n();

// 通用 Skill：读取 ~/.agents/skills 目录下的 Skill（SKILL.md 元数据），
// 支持从 SkillHub / 魔搭社区 通过链接安装（功能同 Claude Code，仅安装目录不同）。
// 启停：物理移动到 ~/.agents/.disabled/（与 skills 目录同级，见 skill-disabled.js）；
// 分类：按用途把 Skill 分组，可多选；生效的是已选分类的并集（见 preload/services/common.js）。

// 卡片上展示实际目录（停用项在 ~/.agents/.disabled 下），home 缩写为 ~
const displayPath = (absPath) => {
  if (!absPath) return "";
  try {
    const home = window.utools.getPath("home");
    if (home && absPath.startsWith(home)) {
      return `~${absPath.slice(home.length).replace(/\\/g, "/")}`;
    }
  } catch (e) {
    /* 非 uTools 环境直接显示绝对路径 */
  }
  return absPath;
};

const parseFrontmatter = (yamlStr) => {
  if (!yamlStr) return {};
  const result = {};
  const lines = yamlStr.split('\n');
  let currentKey = null;
  let currentValue = [];
  let isMultiline = false;
  let multilineType = null;

  for (const line of lines) {
    const keyMatch = line.match(/^(\w+):\s*(.*)$/);
    if (keyMatch && !isMultiline) {
      if (currentKey) result[currentKey] = currentValue.join('\n').trim();
      currentKey = keyMatch[1];
      const valuePart = keyMatch[2];
      if (valuePart === '>' || valuePart === '|') {
        isMultiline = true; multilineType = valuePart; currentValue = [];
      } else if (valuePart.startsWith('>') || valuePart.startsWith('|')) {
        isMultiline = true; multilineType = valuePart[0]; currentValue = [valuePart.slice(1).trim()];
      } else {
        currentValue = [valuePart];
      }
    } else if (isMultiline && currentKey) {
      if (line.match(/^\w+:\s/) && !line.startsWith(' ') && !line.startsWith('\t')) {
        result[currentKey] = multilineType === '>' ? currentValue.join(' ').trim() : currentValue.join('\n').trim();
        const newKeyMatch = line.match(/^(\w+):\s*(.*)$/);
        currentKey = newKeyMatch[1];
        const newValuePart = newKeyMatch[2];
        if (newValuePart === '>' || newValuePart === '|') {
          isMultiline = true; multilineType = newValuePart; currentValue = [];
        } else if (newValuePart.startsWith('>') || newValuePart.startsWith('|')) {
          isMultiline = true; multilineType = newValuePart[0]; currentValue = [newValuePart.slice(1).trim()];
        } else {
          isMultiline = false; currentValue = [newValuePart];
        }
      } else {
        currentValue.push(line.trim());
      }
    }
  }

  if (currentKey) {
    if (isMultiline && multilineType === '>') result[currentKey] = currentValue.join(' ').trim();
    else result[currentKey] = currentValue.join('\n').trim();
  }
  return result;
};

const skills = ref([]);
const loading = ref(false);
const showDetailDialog = ref(false);
const selectedSkill = ref(null);

// 分类：按用途把 Skill 分组，可以多选；生效的是已选分类的并集（服务层物理移动 .disabled 目录）
const categories = ref([]);
const activeCategoryIds = ref([]);
const categoriesEnabled = ref(false);
const extraSkillDirs = ref([]);
const excludedSkillDirs = ref([]);
const showCategoryManager = ref(false);
const draft = ref(null);
const showCategoryPanel = ref(false);
const pendingCategory = ref(null);
const editingCategoryId = ref(null);
const editingName = ref("");
const categorySkillQuery = ref("");
let selectionBeforeNew = "";

const loadSkills = () => {
  loading.value = true;
  try {
    skills.value = window.services.readCommonSkills();
  } catch (e) {
    console.error("加载通用 Skill 失败:", e);
    skills.value = [];
  }
  setTimeout(() => { loading.value = false; }, 50);
};

const loadCategories = () => {
  try {
    const data = window.services.getSkillCategories();
    categories.value = Array.isArray(data?.categories) ? data.categories : [];
    activeCategoryIds.value = Array.isArray(data?.activeIds) ? data.activeIds : [];
    categoriesEnabled.value = !!data?.enabled;
    extraSkillDirs.value = Array.isArray(data?.extraSkillDirs) ? data.extraSkillDirs : [];
    excludedSkillDirs.value = Array.isArray(data?.excludedSkillDirs) ? data.excludedSkillDirs : [];
  } catch (e) {
    console.error("加载 Skill 分类失败:", e);
    categories.value = [];
    activeCategoryIds.value = [];
    categoriesEnabled.value = false;
    extraSkillDirs.value = [];
    excludedSkillDirs.value = [];
  }
};

const loadAll = () => {
  loadSkills();
  loadCategories();
};

// 切回本页时自动刷新（页面用 v-show 保活，onMounted 不会再跑）
const { autoRefreshing } = usePageRefresh("common", "skill", loadAll);

const activeCategories = computed(() => {
  const ids = new Set(activeCategoryIds.value);
  return categories.value.filter((c) => ids.has(c.id));
});

// 触发器宽度有限：两个以内全显示，再多就只留一个并补「+N」，完整名单在 title 里
const triggerCategories = computed(() =>
  activeCategories.value.length <= 2 ? activeCategories.value : activeCategories.value.slice(0, 1)
);

const triggerOverflowCount = computed(() =>
  Math.max(0, activeCategories.value.length - triggerCategories.value.length)
);

// 两个标签同显时各让一半宽度，避免第二个被裁掉
const triggerTagMaxWidth = computed(() => (triggerCategories.value.length > 1 ? 84 : 120));

const activeCategoryNames = computed(() =>
  activeCategories.value.map((c) => c.name).join(', ')
);

const categoryTagTitle = (category) =>
  `${category.name} · ${t('commonApp.skill.category.categoryCount', { count: category.skillDirs.length })}`;

const categoryFailureText = (applied) =>
  (applied?.failed || [])
    .map((f) => `${f.name} (${f.action}): ${f.error}`)
    .join('; ');

// applied 为 null 表示「不限制」（一个分类都没选），此时只提示选择状态，不操作目录
const notifyCategoryResult = (result, { names = [], action = 'apply' } = {}) => {
  const applied = result?.applied;
  const label = names.join(' + ');
  if (!applied) {
    if (action === 'clear') MessagePlugin.success(t('commonApp.skill.category.cleared'));
    return;
  }
  if (applied.failed?.length) {
    MessagePlugin.error(t('commonApp.skill.category.applyPartial', {
      count: applied.failed.length,
      detail: categoryFailureText(applied),
    }));
  } else if (applied.missing?.length) {
    MessagePlugin.warning(t('commonApp.skill.category.applyMissing', {
      count: applied.missing.length,
      names: applied.missing.join(', '),
    }));
  } else {
    MessagePlugin.success(t('commonApp.skill.category.applySuccess', {
      names: label,
      count: applied.enabled.length,
    }));
  }
};

const applyCategorySelection = (ids) => {
  try {
    const result = window.services.setActiveSkillCategories(ids);
    loadCategories();
    loadSkills();
    const names = (result?.activeIds || [])
      .map((id) => categories.value.find((c) => c.id === id)?.name)
      .filter(Boolean);
    notifyCategoryResult(result, { names, action: ids.length ? 'apply' : 'clear' });
    return result;
  } catch (e) {
    console.error("应用 Skill 分类失败:", e);
    MessagePlugin.error(t('commonApp.skill.category.applyFailed', { message: e.message }));
    loadCategories();
    return null;
  }
};

// 顶部标签：点一下把该分类加入 / 移出当前选择（多选，并集生效）
const toggleActiveCategory = (id) => {
  const set = new Set(activeCategoryIds.value);
  if (set.has(id)) set.delete(id);
  else set.add(id);
  applyCategorySelection([...set]);
};

const clearActiveCategories = () => {
  applyCategorySelection([]);
};

// uTools 指令「分类：<名称>」（兼容旧「场景：<名称>」）进入时由 index.vue 的深链调用。
// 把命中的分类加入当前选择，而不是整份替换，方便用指令一点点拼出并集。
const applyCategoryFromCommand = (payload) => {
  loadCategories();
  const name = String(payload || '')
    .trim()
    .replace(/^(分类|场景)[:：]\s*/, '')
    .trim();
  if (!name) return;
  const category = categories.value.find((c) => c.name === name);
  if (category) {
    if (activeCategoryIds.value.includes(category.id)) {
      MessagePlugin.info(t('commonApp.skill.category.alreadyActive', { name }));
      return;
    }
    const next = [...activeCategoryIds.value, category.id];
    const result = applyCategorySelection(next);
    if (result && !result.applied) {
      MessagePlugin.warning(t('commonApp.skill.category.switchNotFound', { name }));
    }
    return;
  }
  MessagePlugin.warning(t('commonApp.skill.category.switchNotFound', { name }));
};

// ---------- 分类管理弹窗 ----------
const cloneCategory = (category) => ({
  id: category.id,
  name: category.name,
  skillDirs: [...(category.skillDirs || [])],
});

const focusCategoryNameInput = () => {
  nextTick(() => {
    const input = document.querySelector('.category-inline-name input');
    if (input) {
      input.focus();
      input.select?.();
    }
  });
};

const openCategoryManager = () => {
  loadCategories();
  pendingCategory.value = null;
  editingCategoryId.value = null;
  editingName.value = "";
  categorySkillQuery.value = "";
  const first = activeCategories.value[0] || categories.value[0] || null;
  draft.value = first ? cloneCategory(first) : null;
  showCategoryManager.value = true;
};

// 关闭弹窗视为取消：未命名的草稿不落库
const closeCategoryManager = () => {
  pendingCategory.value = null;
  editingCategoryId.value = null;
  editingName.value = "";
  categorySkillQuery.value = "";
};

const startNewCategory = () => {
  if (editingCategoryId.value) cancelRename();
  if (pendingCategory.value) {
    focusCategoryNameInput();
    return;
  }
  selectionBeforeNew = draft.value?.id || "";
  const category = { id: "", name: "", skillDirs: [] };
  pendingCategory.value = category;
  draft.value = category;
  categorySkillQuery.value = "";
  focusCategoryNameInput();
};

const cancelNewCategory = () => {
  pendingCategory.value = null;
  const previous =
    categories.value.find((c) => c.id === selectionBeforeNew) ||
    activeCategories.value[0] ||
    categories.value[0] ||
    null;
  draft.value = previous ? cloneCategory(previous) : null;
};

// 回车 / 勾选 / 失焦：有名字才创建，空名字视为取消
const commitNewCategory = () => {
  const category = pendingCategory.value;
  if (!category) return;
  const name = String(category.name || "").trim();
  if (!name) {
    cancelNewCategory();
    return;
  }
  try {
    const result = window.services.saveSkillCategory({
      name,
      skillDirs: category.skillDirs,
    });
    pendingCategory.value = null;
    loadCategories();
    draft.value = cloneCategory(result.category);
    MessagePlugin.success(t('commonApp.skill.category.saved', { name: result.category.name }));
  } catch (e) {
    MessagePlugin.error(e.message || t('commonApp.skill.category.nameRequired'));
    focusCategoryNameInput();
  }
};

// 失焦即视为确定：有名字创建，没名字取消（勾/叉只保留取消按钮）
const onNewCategoryBlur = () => {
  commitNewCategory();
};

const selectPendingCategory = () => {
  if (pendingCategory.value) draft.value = pendingCategory.value;
};

const selectDraftCategory = (category) => {
  if (editingCategoryId.value && editingCategoryId.value !== category.id) {
    editingCategoryId.value = null;
    editingName.value = "";
  }
  categorySkillQuery.value = "";
  draft.value = cloneCategory(category);
};

const startRename = (category) => {
  if (pendingCategory.value) cancelNewCategory();
  draft.value = cloneCategory(category);
  editingCategoryId.value = category.id;
  editingName.value = category.name;
  focusCategoryNameInput();
};

const cancelRename = () => {
  editingCategoryId.value = null;
  editingName.value = "";
};

const commitRename = (category) => {
  if (editingCategoryId.value !== category.id) return;
  const name = editingName.value.trim();
  if (!name) {
    cancelRename();
    return;
  }
  if (name === category.name) {
    cancelRename();
    return;
  }
  try {
    const result = window.services.saveSkillCategory({
      id: category.id,
      name,
      skillDirs: category.skillDirs,
    });
    loadCategories();
    if (draft.value?.id === category.id) draft.value = cloneCategory(result.category);
    cancelRename();
    MessagePlugin.success(t('commonApp.skill.category.saved', { name: result.category.name }));
  } catch (e) {
    MessagePlugin.error(e.message || t('commonApp.skill.category.nameRequired'));
    focusCategoryNameInput();
  }
};

// 右侧：单列清单，勾选即加入分类，位置保持不变（不拆成已加入 / 未加入两栏）
const draftSkillSet = computed(() => new Set(draft.value?.skillDirs || []));

const filteredDraftSkills = computed(() => {
  const q = categorySkillQuery.value.trim().toLowerCase();
  if (!q) return skills.value;
  return skills.value.filter((s) =>
    String(s.name || '').toLowerCase().includes(q) ||
    String(s.dirName || '').toLowerCase().includes(q)
  );
});

const toggleDraftSkill = (name, checked) => {
  if (!draft.value) return;
  const set = new Set(draft.value.skillDirs);
  if (checked) set.add(name);
  else set.delete(name);
  draft.value.skillDirs = [...set];
};

const draftAllFilteredSelected = computed(
  () => !!draft.value && filteredDraftSkills.value.length > 0 &&
    filteredDraftSkills.value.every((s) => draftSkillSet.value.has(s.dirName))
);

// 搜索时只对当前可见项全选 / 清空
const toggleDraftAll = () => {
  if (!draft.value) return;
  const set = new Set(draft.value.skillDirs);
  if (draftAllFilteredSelected.value) {
    filteredDraftSkills.value.forEach((s) => set.delete(s.dirName));
  } else {
    filteredDraftSkills.value.forEach((s) => set.add(s.dirName));
  }
  draft.value.skillDirs = [...set];
};

const saveDraft = (apply) => {
  if (!draft.value) return;
  try {
    let categoryId = draft.value.id;
    if (!categoryId) {
      const name = String(draft.value.name || "").trim();
      if (!name) {
        MessagePlugin.error(t('commonApp.skill.category.nameRequired'));
        focusCategoryNameInput();
        return;
      }
      const created = window.services.saveSkillCategory({
        name,
        skillDirs: draft.value.skillDirs,
      });
      pendingCategory.value = null;
      loadCategories();
      draft.value = cloneCategory(created.category);
      categoryId = created.category.id;
      MessagePlugin.success(t('commonApp.skill.category.saved', { name: created.category.name }));
    } else {
      const current = categories.value.find((c) => c.id === categoryId);
      const result = window.services.saveSkillCategory({
        id: categoryId,
        name: current?.name || draft.value.name,
        skillDirs: draft.value.skillDirs,
      });
      loadCategories();
      draft.value = cloneCategory(result.category);
      MessagePlugin.success(t('commonApp.skill.category.saved', { name: result.category.name }));
    }
    loadSkills();
    if (apply) {
      // 勾选该分类并立即生效（若已在选择里则保持，重新并集后重放一次）
      const next = new Set(activeCategoryIds.value);
      next.add(categoryId);
      applyCategorySelection([...next]);
      showCategoryManager.value = false;
    }
  } catch (e) {
    MessagePlugin.error(e.message || t('commonApp.skill.category.applyFailed', { message: '' }));
  }
};

const removeDraftCategory = () => {
  if (!draft.value?.id) return;
  try {
    window.services.deleteSkillCategory(draft.value.id);
    loadCategories();
    loadSkills();
    MessagePlugin.success(t('commonApp.skill.category.deleted'));
    const first = categories.value[0] || null;
    draft.value = pendingCategory.value || (first ? cloneCategory(first) : null);
    categorySkillQuery.value = "";
    cancelRename();
  } catch (e) {
    MessagePlugin.error(e.message || t('commonApp.skill.category.applyFailed', { message: '' }));
  }
};

const onGlobalKeydown = (event) => {
  if (event.key !== "Escape" || !showCategoryManager.value) return;
  if (pendingCategory.value) cancelNewCategory();
  if (editingCategoryId.value) cancelRename();
};

// 通用安装弹窗（SkillHub / 魔搭社区）
const installDialogRef = ref(null);
const SKILL_INSTALL_CONFIG = {
  getSkillsPath: 'getCommonSkillsPath',
  installSkill: 'installCommonSkill',
  installSkillFromModelScope: 'installCommonSkillFromModelScope',
  completeSkillInstall: 'completeCommonSkillInstall',
  cancelSkillInstall: 'cancelCommonSkillInstall',
  // skills.sh：详情页链接 / npx 命令 → ~/.agents/skills
  fetchSkillsShInfo: 'fetchSkillsShInfo',
  installSkillsShSkill: 'installCommonSkillFromSkillsSh',
};
const openInstallWithUrl = (url) => {
  installDialogRef.value?.open(url);
};

defineExpose({ openInstallWithUrl, applyCategoryFromCommand });

const openDetail = (skill) => {
  selectedSkill.value = skill;
  showDetailDialog.value = true;
};

const toggleSkill = (skill, enabled) => {
  const result = window.services.setCommonSkillEnabled(skill.dirName, enabled);
  if (result.success) {
    MessagePlugin.success(enabled ? t('commonApp.skill.enabledToast', { name: skill.name }) : t('commonApp.skill.disabledToast', { name: skill.name }));
    skill.enabled = enabled;
    // 分类生效中：这次启停只改本次并集（服务层记入 extra / excluded），不动分类绑定。
    // 同时重读列表，让卡片按实际目录刷新（停用项落在 .disabled）。
    loadSkills();
    loadCategories();
  } else {
    MessagePlugin.error(result.error || (enabled ? t('commonApp.skill.enableFailed') : t('commonApp.skill.disableFailed')));
  }
};

const deleteSkill = (skill) => {
  const result = window.services.deleteCommonSkill(skill.dirName);
  if (result.success) {
    MessagePlugin.success(t('commonApp.skill.deletedToast', { name: skill.name }));
    loadAll();
  } else {
    MessagePlugin.error(result.error || t('common.deleteFailed'));
  }
};

const openSkillDir = (skill) => {
  try {
    window.utools.shellOpenPath(skill.dir);
  } catch {
    MessagePlugin.error(t('commonApp.skill.openFolderFailed'));
  }
};

const openCommonSkillsDir = () => {
  try {
    window.services.openCommonSkillsDir();
  } catch {
    MessagePlugin.error(t('commonApp.skill.openDirFailed'));
  }
};

const enabledSkills = computed(() => skills.value.filter(s => s.enabled));
const disabledSkills = computed(() => skills.value.filter(s => !s.enabled));

onMounted(() => {
  loadAll();
  // 桌面版托盘也能切场景：窗口重新获得焦点时刷新，避免主界面显示旧状态
  window.addEventListener('focus', loadAll);
  // Esc 关闭弹窗前先撤销行内编辑，避免输入框 blur 把未确认的名字提交
  window.addEventListener('keydown', onGlobalKeydown, true);
});

onBeforeUnmount(() => {
  window.removeEventListener('focus', loadAll);
  window.removeEventListener('keydown', onGlobalKeydown, true);
});
</script>

<template>
  <div class="skill-container">
    <div class="section-header">
      <span class="skill-tip">{{ t('commonApp.skill.tipPrefix') }}<span class="hint-link" @click="openCommonSkillsDir">~/.agents/skills</span>{{ t('commonApp.skill.tipSuffix') }}</span>
      <Space size="small">
        <!-- 分类多选：输入框显示已选分类，展开后平铺展示全部标签，点标签加入 / 移出 -->
        <Popup
          v-if="categories.length"
          v-model:visible="showCategoryPanel"
          trigger="click"
          placement="bottom-left"
          :destroy-on-close="false"
          overlay-inner-class-name="skill-category-panel"
          :overlay-inner-style="{ padding: '12px' }"
        >
          <div
            class="skill-category-trigger"
            :class="{ 'is-open': showCategoryPanel, 'has-selection': activeCategories.length > 0 }"
            :title="activeCategoryNames"
          >
            <span v-if="!activeCategories.length" class="skill-category-placeholder">
              {{ t('commonApp.skill.category.placeholder') }}
            </span>
            <div v-else class="skill-category-trigger-tags">
              <Tag
                v-for="category in triggerCategories"
                :key="category.id"
                class="skill-category-tag"
                theme="success"
                variant="light-outline"
                size="small"
                :max-width="triggerTagMaxWidth"
                :title="categoryTagTitle(category)"
              >
                {{ category.name }}
              </Tag>
              <Tag
                v-if="triggerOverflowCount"
                class="skill-category-tag is-overflow"
                theme="default"
                variant="light"
                size="small"
              >
                +{{ triggerOverflowCount }}
              </Tag>
            </div>
            <ChevronDownIcon
              class="skill-category-chevron"
              :class="{ 'is-open': showCategoryPanel }"
              size="16px"
            />
          </div>

          <template #content>
            <div class="skill-category-panel-head">
              <span>{{ t('commonApp.skill.category.panelTitle', { count: activeCategories.length }) }}</span>
              <Button
                v-if="categoriesEnabled && activeCategories.length"
                size="small"
                variant="text"
                @click="clearActiveCategories"
              >
                {{ t('commonApp.skill.category.clearActive') }}
              </Button>
            </div>
            <div class="skill-category-panel-tags">
              <Tag
                v-for="category in categories"
                :key="category.id"
                class="skill-category-option"
                :class="{ 'is-active': activeCategoryIds.includes(category.id) }"
                :theme="activeCategoryIds.includes(category.id) ? 'success' : 'default'"
                :variant="activeCategoryIds.includes(category.id) ? 'light-outline' : 'outline'"
                size="small"
                :title="t('commonApp.skill.category.tagHint', { count: category.skillDirs.length })"
                @click="toggleActiveCategory(category.id)"
              >
                {{ category.name }}
              </Tag>
            </div>
          </template>
        </Popup>
        <Button size="small" variant="outline" @click="openCategoryManager">
          <template #icon><SettingIcon /></template>
          {{ t('commonApp.skill.category.manage') }}
        </Button>
        <Button size="small" theme="primary" @click="installDialogRef?.open()">
          <template #icon><DownloadIcon /></template> {{ t('skill.install.title') }}
        </Button>
        <Tooltip :content="t('common.refresh')" placement="top">
          <Button size="small" variant="outline" :loading="loading || autoRefreshing" @click="loadSkills">
            <template #icon><RefreshIcon /></template>
          </Button>
        </Tooltip>
      </Space>
    </div>

    <div v-if="!skills.length" class="empty-state">
      <Empty :description="t('commonApp.skill.empty', { path: '~/.agents/skills' })">
        <template #action>
          <Button size="small" theme="primary" @click="openCommonSkillsDir">
            <template #icon><FolderOpen1Icon /></template> {{ t('commonApp.skill.createAndOpen') }}
          </Button>
        </template>
      </Empty>
    </div>

    <div v-else class="skill-list">
      <!-- 已启用 -->
      <SkillCard
        v-for="skill in enabledSkills"
        :key="skill.dirName"
        :name="skill.name"
        @detail="openDetail(skill)"
      >
        <template #header-extra>
          <Tag size="small" variant="light" theme="success">{{ t('common.enabled') }}</Tag>
        </template>
        <template #actions>
          <Space size="small">
            <Switch :value="true" @change="(val) => toggleSkill(skill, val)" />
            <Tooltip :content="t('commonApp.skill.openFolder')" placement="top">
              <Button size="small" theme="default" variant="text" @click.stop="openSkillDir(skill)"><FolderOpen1Icon /></Button>
            </Tooltip>
            <Popconfirm theme="danger" :content="t('commonApp.skill.deleteConfirm')" @confirm="deleteSkill(skill)">
              <Tooltip :content="t('common.delete')" placement="top">
                <Button size="small" theme="danger" variant="text"><DeleteIcon /></Button>
              </Tooltip>
            </Popconfirm>
          </Space>
        </template>
        <template #description>{{ parseFrontmatter(skill.frontmatter).description || t('skill.noDescription') }}</template>
        <template #meta>
          <Tag size="small" variant="light" theme="primary">{{ t('commonApp.skill.fileCount', { count: skill.fileCount }) }}</Tag>
          <span class="skill-dir-name">{{ displayPath(skill.dir) }}</span>
        </template>
      </SkillCard>

      <!-- 已禁用分组 -->      <template v-if="disabledSkills.length > 0">
        <div class="skill-section-divider">
          <span class="skill-section-label">{{ t('commonApp.skill.disabledGroup', { count: disabledSkills.length }) }}</span>
        </div>
        <SkillCard
          v-for="skill in disabledSkills"
          :key="skill.dirName + '-disabled'"
          :name="skill.name"
          disabled
          @detail="openDetail(skill)"
        >
          <template #header-extra>
            <Tag size="small" variant="light" theme="default">{{ t('common.disabled') }}</Tag>
          </template>
          <template #actions>
            <Space size="small">
              <Switch :value="false" @change="(val) => toggleSkill(skill, val)" />
              <Tooltip :content="t('commonApp.skill.openFolder')" placement="top">
                <Button size="small" theme="default" variant="text" @click.stop="openSkillDir(skill)"><FolderOpen1Icon /></Button>
              </Tooltip>
              <Popconfirm theme="danger" :content="t('commonApp.skill.deleteConfirm')" @confirm="deleteSkill(skill)">
                <Tooltip :content="t('common.delete')" placement="top">
                  <Button size="small" theme="danger" variant="text"><DeleteIcon /></Button>
                </Tooltip>
              </Popconfirm>
            </Space>
          </template>
          <template #description>{{ parseFrontmatter(skill.frontmatter).description || t('skill.noDescription') }}</template>
          <template #meta>
            <Tag size="small" variant="light" theme="primary">{{ t('commonApp.skill.fileCount', { count: skill.fileCount }) }}</Tag>
            <span class="skill-dir-name">{{ displayPath(skill.dir) }}</span>
          </template>
        </SkillCard>
      </template>
    </div>

    <!-- 详情弹窗 -->
    <Dialog v-model:visible="showDetailDialog" width="600px" :footer="false">
      <template #header>
        <div class="detail-dialog-header">
          <span>{{ selectedSkill?.name || t('commonApp.skill.detailTitle') }}</span>
          <Tooltip :content="t('commonApp.skill.openFolder')" placement="top">
            <Button size="small" variant="outline" @click="openSkillDir(selectedSkill)">
              <template #icon><FolderOpen1Icon style="font-size: 14px" /></template> {{ t('commonApp.skill.folder') }}
            </Button>
          </Tooltip>
        </div>
      </template>
      <div v-if="selectedSkill" class="skill-detail">
        <div class="detail-info-grid">
          <div class="detail-info-item"><span class="detail-info-label">{{ t('common.name') }}</span><span class="detail-info-value">{{ selectedSkill.name }}</span></div>
          <div class="detail-info-item"><span class="detail-info-label">{{ t('commonApp.skill.status') }}</span><Tag size="small" :theme="selectedSkill.enabled ? 'success' : 'default'" variant="light">{{ selectedSkill.enabled ? t('common.enabled') : t('common.disabled') }}</Tag></div>
          <div class="detail-info-item"><span class="detail-info-label">{{ t('commonApp.skill.dirName') }}</span><span class="detail-info-value">{{ selectedSkill.dirName }}</span></div>
          <div class="detail-info-item"><span class="detail-info-label">{{ t('commonApp.skill.fileCountLabel') }}</span><span class="detail-info-value">{{ selectedSkill.fileCount }}</span></div>
          <div class="detail-info-item detail-info-item--full"><span class="detail-info-label">{{ t('commonApp.skill.path') }}</span><span class="detail-info-value mono" style="font-size:12px;word-break:break-all;">{{ selectedSkill.dir }}</span></div>
        </div>
        <div v-if="parseFrontmatter(selectedSkill.frontmatter).description" class="detail-section">
          <div class="detail-section-title">{{ t('commonApp.skill.description') }}</div>
          <div class="detail-desc">{{ parseFrontmatter(selectedSkill.frontmatter).description }}</div>
        </div>
        <div v-if="parseFrontmatter(selectedSkill.frontmatter).instructions" class="detail-section">
          <div class="detail-section-title">{{ t('commonApp.skill.instructions') }}</div>
          <div class="detail-desc">{{ parseFrontmatter(selectedSkill.frontmatter).instructions }}</div>
        </div>
      </div>
    </Dialog>

    <!-- 分类管理弹窗 -->
    <Dialog
      v-model:visible="showCategoryManager"
      width="760px"
      :header="t('commonApp.skill.category.managerTitle')"
      :footer="false"
      @close="closeCategoryManager"
    >
      <div class="category-manager">
        <div class="category-manager-side">
          <div class="category-manager-side-head">
            <span class="category-manager-side-title">{{ t('commonApp.skill.category.listTitle') }}</span>
            <Tooltip :content="t('commonApp.skill.category.bindingHint')" placement="top">
              <span class="category-manager-side-hint">{{ t('commonApp.skill.category.activeHint') }}</span>
            </Tooltip>
          </div>
          <div class="category-manager-list">
            <div
              v-for="category in categories"
              :key="category.id"
              class="category-manager-item"
              :class="{ 'is-active': draft && draft.id === category.id }"
              @click="selectDraftCategory(category)"
            >
              <template v-if="editingCategoryId === category.id">
                <Input
                  class="category-inline-name"
                  size="small"
                  v-model="editingName"
                  :maxlength="30"
                  @enter="commitRename(category)"
                  @blur="commitRename(category)"
                />
                <Button
                  class="category-inline-action"
                  size="small"
                  variant="text"
                  @mousedown.prevent
                  @click.stop="cancelRename"
                >
                  <template #icon><CloseIcon /></template>
                </Button>
              </template>
              <template v-else>
                <Checkbox
                  class="category-active-check"
                  :checked="activeCategoryIds.includes(category.id)"
                  @click.stop
                  @change="() => toggleActiveCategory(category.id)"
                />
                <span class="category-manager-name">{{ category.name }}</span>
                <span class="category-manager-meta">
                  <span class="category-manager-count">{{ t('commonApp.skill.category.categoryCount', { count: category.skillDirs.length }) }}</span>
                  <Tooltip :content="t('commonApp.skill.category.rename')" placement="top">
                    <Button
                      class="category-edit-btn"
                      size="small"
                      variant="text"
                      @click.stop="startRename(category)"
                    >
                      <template #icon><EditIcon /></template>
                    </Button>
                  </Tooltip>
                </span>
              </template>
            </div>

            <!-- 新建：直接在列表里以输入框维护名字，空名字取消时不落库 -->
            <div
              v-if="pendingCategory"
              class="category-manager-item is-active"
              @click="selectPendingCategory"
            >
              <Input
                class="category-inline-name"
                size="small"
                v-model="pendingCategory.name"
                :placeholder="t('commonApp.skill.category.namePlaceholder')"
                :maxlength="30"
                @enter="commitNewCategory"
                @blur="onNewCategoryBlur"
              />
              <Button
                class="category-inline-action"
                size="small"
                variant="text"
                @mousedown.prevent
                @click.stop="cancelNewCategory"
              >
                <template #icon><CloseIcon /></template>
              </Button>
            </div>

            <Button
              class="category-manager-add"
              size="small"
              variant="text"
              :disabled="!!pendingCategory"
              @click="startNewCategory"
            >
              <template #icon><AddIcon /></template>
              {{ t('commonApp.skill.category.newCategory') }}
            </Button>
          </div>
        </div>

        <div v-if="draft" class="category-manager-detail">
          <div class="category-manager-skills-head">
            <div class="category-manager-skills-title">
              <span class="category-manager-skills-name">
                {{ draft.name || t('commonApp.skill.category.newCategory') }}
              </span>
              <span class="category-manager-skills-count">
                {{ t('commonApp.skill.category.selectedSummary', { selected: draft.skillDirs.length, total: skills.length }) }}
              </span>
            </div>
            <Button
              size="small"
              variant="text"
              :disabled="!skills.length"
              @click="toggleDraftAll"
            >
              {{ draftAllFilteredSelected ? t('commonApp.skill.category.clearAll') : t('commonApp.skill.category.selectAll') }}
            </Button>
          </div>

          <Input
            v-if="skills.length"
            v-model="categorySkillQuery"
            class="category-skill-search"
            size="small"
            clearable
            :placeholder="t('commonApp.skill.category.searchPlaceholder')"
          >
            <template #prefixIcon><SearchIcon /></template>
          </Input>

          <div class="category-skill-box">
            <div v-if="!skills.length" class="category-skill-empty">
              {{ t('commonApp.skill.category.noSkills') }}
            </div>
            <div v-else-if="!filteredDraftSkills.length" class="category-skill-empty">
              {{ t('commonApp.skill.category.searchEmpty') }}
            </div>
            <div v-else class="category-skill-list">
              <div
                v-for="skill in filteredDraftSkills"
                :key="skill.dirName"
                class="category-skill-item"
                :class="{ 'is-selected': draftSkillSet.has(skill.dirName) }"
                @click="toggleDraftSkill(skill.dirName, !draftSkillSet.has(skill.dirName))"
              >
                <Checkbox
                  :checked="draftSkillSet.has(skill.dirName)"
                  @click.stop
                  @change="(val) => toggleDraftSkill(skill.dirName, val)"
                />
                <div class="category-skill-text">
                  <span class="category-skill-name">{{ skill.name }}</span>
                  <span v-if="skill.dirName !== skill.name" class="category-skill-dir">{{ skill.dirName }}</span>
                </div>
                <Tag size="small" variant="light" :theme="skill.enabled ? 'success' : 'default'">
                  {{ skill.enabled ? t('common.enabled') : t('common.disabled') }}
                </Tag>
              </div>
            </div>
          </div>

          <div v-if="extraSkillDirs.length || excludedSkillDirs.length" class="category-manager-hint">
            {{ t('commonApp.skill.category.overrideHint', {
              added: extraSkillDirs.length,
              removed: excludedSkillDirs.length,
            }) }}
          </div>

          <div class="category-manager-actions">
            <Popconfirm
              v-if="draft.id"
              theme="danger"
              :content="t('commonApp.skill.category.deleteConfirm')"
              @confirm="removeDraftCategory"
            >
              <Button size="small" theme="danger" variant="outline">{{ t('common.delete') }}</Button>
            </Popconfirm>
            <div class="category-manager-actions-right">
              <Button size="small" variant="outline" @click="saveDraft(false)">
                {{ t('commonApp.skill.category.save') }}
              </Button>
              <Button size="small" theme="primary" @click="saveDraft(true)">
                {{ t('commonApp.skill.category.saveAndApply') }}
              </Button>
            </div>
          </div>
        </div>

        <div v-else class="category-manager-empty-detail">
          {{ t('commonApp.skill.category.empty') }}
        </div>
      </div>
    </Dialog>

    <!-- 通用安装弹窗（SkillHub / 魔搭社区） -->
    <SkillInstallDialog
      ref="installDialogRef"
      :service-config="SKILL_INSTALL_CONFIG"
      manual-dir-label="~/.agents/skills"
      @installed="loadSkills"
    />
  </div>
</template>
