<script setup>
import { computed } from "vue";
import { Cascader, Checkbox } from "tdesign-vue-next";
import BrandMark from "./BrandMark.vue";

// 模型级联：在 TDesign Cascader 的选项行与已选值上补品牌图标。
//
// 选项对象的形状仍是 TDesign 的 { label, value, children }，另外允许两个只读字段：
//   brand    —— 该模型的品牌对象；供应商父节点不传，父节点就不显示图标
//   markName —— 悬停提示用的名字（默认取 brand.name）
// 图标口径交给调用方：网关 / 下发弹窗有供应商上下文，用 modelBrandFor(id, provider)；
// 别名这类「不是模型」的映射名不传 brand，于是那一行原样无图标。
const props = defineProps({
  modelValue: { type: [String, Number, Array], default: undefined },
  options: { type: Array, default: () => [] },
  multiple: { type: Boolean, default: false },
  filterable: { type: Boolean, default: false },
  clearable: { type: Boolean, default: true },
  size: { type: String, default: "medium" },
  placeholder: { type: String, default: "" },
  // 透传给 TDesign 的弹层配置（overlayClassName 等）；这里只做透传，不改语义。
  popupProps: { type: Object, default: null },
});
const emit = defineEmits(["update:modelValue", "change"]);

const selectedValues = computed(() => {
  const value = props.modelValue;
  if (Array.isArray(value)) return value.map((item) => String(item));
  if (value === undefined || value === null || value === "") return [];
  return [String(value)];
});
const isChecked = (value) => selectedValues.value.includes(String(value));

// value → 选项节点（带完整路径）：已选值在输入框里只剩 value 字符串，
// 用它反查图标、标签与「供应商 / 模型」的完整路径（与 TDesign 默认展示一致）。
const nodesByValue = computed(() => {
  const map = new Map();
  const walk = (nodes, parents) => {
    for (const node of nodes || []) {
      if (!node) continue;
      const path = [...parents, node];
      if (node.value !== undefined) map.set(String(node.value), { node, path });
      if (node.children) walk(node.children, path);
    }
  };
  walk(props.options, []);
  return map;
});

const entryOf = (value) => nodesByValue.value.get(String(value)) || null;
const brandOf = (value) => {
  const entry = entryOf(value);
  return entry ? entry.node.brand || null : null;
};
const labelOf = (value) => {
  const entry = entryOf(value);
  if (!entry) return String(value);
  return entry.path.map((node) => node.label).filter(Boolean).join(" / ");
};
const markNameOf = (value) => {
  const entry = entryOf(value);
  if (!entry) return "";
  return entry.node.markName || (entry.node.brand && entry.node.brand.name) || "";
};

const tags = computed(() =>
  selectedValues.value.map((value) => ({
    value,
    label: labelOf(value),
    brand: brandOf(value),
    markName: markNameOf(value),
  })),
);

const mergedPopupProps = computed(() => props.popupProps || undefined);

const onInternalChange = (value, context) => {
  emit("update:modelValue", value);
  emit("change", value, context);
};

// 多选是自绘复选框（TDesign 的默认复选框在我们接管 option 后不再出现），
// 点整行等价于切换：TDesign 的 li 点击只负责展开，勾选状态得自己驱动。
const onOptionClick = (onChange) => {
  if (!props.multiple) return;
  onChange();
};

// 已选 tag 的删除：直接改 v-model，绕开 TagInput 内部的标签数组
// （它存的是显示文案，不是我们的 value）。
const removeAt = (index) => {
  const next = tags.value.filter((_, i) => i !== index).map((tag) => tag.value);
  emit("update:modelValue", next);
  emit("change", next, { source: "tag-remove", index });
};
</script>

<template>
  <Cascader
    :value="modelValue"
    :options="options"
    :multiple="multiple"
    :filterable="filterable"
    :clearable="clearable"
    :size="size"
    :placeholder="placeholder"
    :popup-props="mergedPopupProps"
    @change="onInternalChange"
  >
    <!-- 选项行：图标在名称前；多选保留复选框语义 -->
    <template #option="{ item, onChange }">
      <div class="model-cascader-option" @click="onOptionClick(onChange)">
        <Checkbox
          v-if="multiple"
          class="model-cascader-check"
          :checked="isChecked(item.value)"
          @click.stop
          @change="onChange"
        />
        <BrandMark
          v-if="item.brand"
          :brand="item.brand"
          :name="item.markName || ''"
          :size="14"
          class="model-cascader-option-mark"
        />
        <span class="model-cascader-option-label">{{ item.label }}</span>
      </div>
    </template>

    <!-- 已选值：单选显示图标 + 路径；多选把每个已选项渲染成可移除的 tag -->
    <template #valueDisplay>
      <span v-if="!multiple" class="model-cascader-value">
        <BrandMark
          v-if="brandOf(modelValue)"
          :brand="brandOf(modelValue)"
          :name="markNameOf(modelValue)"
          :size="14"
          class="model-cascader-value-mark"
        />
        <span class="model-cascader-value-label">{{ labelOf(modelValue) }}</span>
      </span>
      <span v-else class="model-cascader-tags">
        <span v-for="(tag, index) in tags" :key="tag.value" class="model-cascader-tag" :title="tag.label">
          <BrandMark
            v-if="tag.brand"
            :brand="tag.brand"
            :name="tag.markName"
            :size="12"
            class="model-cascader-tag-mark"
          />
          <span class="model-cascader-tag-label">{{ tag.label }}</span>
          <span
            class="model-cascader-tag-close"
            role="button"
            tabindex="0"
            @click.stop="removeAt(index)"
            @keydown.enter.stop="removeAt(index)"
          >×</span>
        </span>
      </span>
    </template>
  </Cascader>
</template>

<style scoped>
.model-cascader-option {
  display: flex;
  align-items: center;
  gap: 6px;
  min-width: 0;
}
.model-cascader-check {
  margin-right: 2px;
}
.model-cascader-option-label {
  overflow: hidden;
  text-overflow: ellipsis;
  white-space: nowrap;
}
.model-cascader-value {
  display: inline-flex;
  align-items: center;
  gap: 6px;
  min-width: 0;
}
.model-cascader-value-label {
  overflow: hidden;
  text-overflow: ellipsis;
  white-space: nowrap;
}
.model-cascader-tags {
  display: inline-flex;
  align-items: center;
  flex-wrap: wrap;
  gap: 4px;
  min-width: 0;
}
.model-cascader-tag {
  display: inline-flex;
  align-items: center;
  gap: 4px;
  max-width: 100%;
  height: 22px;
  padding: 0 6px;
  border-radius: var(--td-radius-small, 3px);
  background: var(--td-bg-color-component);
  color: var(--td-text-color-primary);
  font-size: 12px;
}
.model-cascader-tag-label {
  overflow: hidden;
  text-overflow: ellipsis;
  white-space: nowrap;
}
.model-cascader-tag-close {
  flex: 0 0 auto;
  cursor: pointer;
  color: var(--td-text-color-placeholder);
  font-size: 12px;
  line-height: 1;
}
.model-cascader-tag-close:hover {
  color: var(--td-text-color-primary);
}
</style>
