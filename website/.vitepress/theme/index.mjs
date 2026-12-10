import { h } from 'vue'
import DefaultTheme from 'vitepress/theme'
import LandingPage from '../../landing/LandingPage.vue'
import AvatarLink from '../../landing/components/AvatarLink.vue'
import './custom.css'

// 落地页与文档页共用默认主题的导航、语言切换与搜索；
// 落地页只把正文区域换成整幅自绘版式（index.md 里 layout: page + sidebar: false）。
// 顶栏在搜索、语言切换之后放一个作者头像，点开是个人主页。
export default {
  extends: DefaultTheme,
  Layout() {
    return h(DefaultTheme.Layout, null, {
      'nav-bar-content-after': () => h(AvatarLink, { size: 26 }),
    })
  },
  enhanceApp({ app }) {
    app.component('LandingPage', LandingPage)
  },
}
