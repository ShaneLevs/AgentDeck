import { createApp } from 'vue'
import TDesign from 'tdesign-vue-next'
import 'tdesign-vue-next/es/style/index.css'
import './theme.css'
import './main.css'
import App from './App.vue'
import { i18n } from './i18n'
import { installLocale } from './composables/useLocale'
import { installAppearance } from './composables/useAppearance'
import { installUnitFormat } from './composables/useUnitFormat'
import { loadModelCatalog } from './utils/modelCatalogState'

// 首帧前解析语言、外观与统计单位，避免界面闪变
installLocale()
installAppearance()
installUnitFormat()

// 模型目录（预设 + 品牌图标）不在包内：启动时从 preload 缓存取一份灌入渲染层，
// 没拉到数据时界面暂时无图标，拿到后靠版本号自动补上，不阻塞首帧。
loadModelCatalog()

const app = createApp(App)
app.use(TDesign)
app.use(i18n)
app.mount('#app')
