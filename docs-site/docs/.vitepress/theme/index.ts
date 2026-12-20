import DefaultTheme from 'vitepress/theme'
import Layout from './Layout.vue'
import PublicSkillHub from './PublicSkillHub.vue'
import DownloadCatalog from './components/DownloadCatalog.vue'
import HomeRuntimes from './components/HomeRuntimes.vue'
import HeroInteractiveDemo from './components/HeroInteractiveDemo.vue'
import HomeComparison from './components/HomeComparison.vue'
import EnterprisePage from './components/EnterprisePage.vue'
import InteractiveTourPage from './components/InteractiveTourPage.vue'
import './custom.css'
import './reading.css'

export default {
  extends: DefaultTheme,
  Layout,
  enhanceApp({ app }) {
    app.component('PublicSkillHub', PublicSkillHub)
    app.component('DownloadCatalog', DownloadCatalog)
    app.component('HomeRuntimes', HomeRuntimes)
    app.component('HeroInteractiveDemo', HeroInteractiveDemo)
    app.component('HomeComparison', HomeComparison)
    app.component('EnterprisePage', EnterprisePage)
    app.component('InteractiveTourPage', InteractiveTourPage)
  },
}
